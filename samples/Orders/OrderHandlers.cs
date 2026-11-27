using System.Net;

namespace Orders;

/// <summary>The HTTP API: <c>GET/POST /orders</c> on D1 (spec §1).</summary>
public class OrderHandlers(OrderService orders, Env env, ILogger<OrderHandlers> logger)
{
    /// <summary>GET /orders: the newest orders.</summary>
    [CloudflareWorker("ListOrders")]
    public async Task<WorkerResponse> List([HttpRoute("GET", "orders")] WorkerRequest req, WorkerContext context)
    {
        var res = req.CreateResponse();
        res.WriteAsJson(new List<Order>(await orders.ListAsync(context.CancellationToken)));
        return res;
    }

    /// <summary>GET /orders/count: the number of orders (a scalar query).</summary>
    [CloudflareWorker("CountOrders")]
    public async Task<WorkerResponse> Count([HttpRoute("GET", "orders/count")] WorkerRequest req, WorkerContext context)
    {
        var res = req.CreateResponse();
        res.WriteString((await orders.CountAsync(context.CancellationToken)).ToString());
        return res;
    }

    /// <summary>GET /orders/{id}: one order or 404.</summary>
    [CloudflareWorker("GetOrder")]
    public async Task<WorkerResponse> Get([HttpRoute("GET", "orders/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        var order = await orders.GetAsync(id, context.CancellationToken);
        if (order is null) return Reject(req, HttpStatusCode.NotFound, "Order not found");
        var res = req.CreateResponse();
        res.WriteAsJson(order);
        return res;
    }

    /// <summary>POST /orders: creates an order from a JSON body, takes the customer's next sequence number, starts the fulfilment workflow and enqueues "order placed"; 201 with a Location header (and <c>x-order-sequence</c>, <c>x-workflow-instance</c>).</summary>
    [CloudflareWorker("CreateOrder")]
    public async Task<WorkerResponse> Create([HttpRoute("POST", "orders")] WorkerRequest req, WorkerContext context)
    {
        var input = await req.ReadFromJsonAsync<NewOrder>();
        if (input is null || string.IsNullOrWhiteSpace(input.Customer)) return Reject(req, HttpStatusCode.BadRequest, "customer is required");
        if (input.AmountCents is < 0 or > OrderService.MaxAmountCents) return Reject(req, HttpStatusCode.BadRequest, "amountCents must be between 0 and 2^53 - 1");
        var id = await orders.CreateAsync(input, context.CancellationToken);
        // The order is stored; now the fulfilment: the customer's sequence number (a Durable Object per customer), the workflow instance order-{id} and the "placed" message.
        var sequence = await env.Counters.GetByName(input.Customer).NextAsync();
        var instance = await env.Fulfilment.CreateAsync(new OrderFlowInput(id, input.Customer, input.AmountCents, input.ShipWithinSeconds ?? FulfilmentHandlers.DefaultShipWithinSeconds), FulfilmentHandlers.InstanceId(id));
        await env.OrderEvents.SendAsync(new OrderPlaced(id, input.Customer, sequence));
        var res = req.CreateResponse(HttpStatusCode.Created);
        res.Headers.Set("location", "/orders/" + id);
        res.Headers.Set("x-order-sequence", sequence.ToString(System.Globalization.CultureInfo.InvariantCulture));
        res.Headers.Set("x-workflow-instance", instance.Id);
        res.WriteAsJson(new Created(id, env.Currency));
        return res;
    }

    /// <summary>POST /orders/bulk: creates many orders atomically in one D1 batch; a rejected statement rolls everything back (409).</summary>
    [CloudflareWorker("CreateOrders")]
    public async Task<WorkerResponse> CreateMany([HttpRoute("POST", "orders/bulk")] WorkerRequest req, WorkerContext context)
    {
        var input = await req.ReadFromJsonAsync<List<NewOrder>>();
        if (input is null || input.Count == 0) return Reject(req, HttpStatusCode.BadRequest, "a non-empty array of orders is required");
        try
        {
            var created = await orders.CreateManyAsync(input, context.CancellationToken);
            var res = req.CreateResponse(HttpStatusCode.Created);
            res.WriteAsJson(new BulkResult(created));
            return res;
        }
        catch (D1Exception e)
        {
            logger.LogWarning("Bulk create rolled back at statement {Index}", e.StatementIndex);
            return Reject(req, HttpStatusCode.Conflict, "The batch was rolled back", $"statement {e.StatementIndex}");
        }
    }

    /// <summary>GET /diagnostics/int64: shows DEC-27: D1 numbers pass through JavaScript doubles, so an integer of 2^53 or more cannot be read as <c>long</c>; select it as TEXT.</summary>
    [CloudflareWorker("Int64Diagnostics")]
    public async Task<WorkerResponse> Int64([HttpRoute("GET", "diagnostics/int64")] WorkerRequest req, WorkerContext context)
    {
        var res = req.CreateResponse();
        try
        {
            var value = await env.Db.Prepare("SELECT 9007199254740993").FirstValueAsync<long>(context.CancellationToken);
            res.WriteString("read as long: " + value);
        }
        catch (D1Exception)
        {
            var text = await env.Db.Prepare("SELECT CAST(9007199254740993 AS TEXT)").FirstValueAsync<string>(context.CancellationToken);
            res.StatusCode = HttpStatusCode.UnprocessableEntity;
            res.WriteString("not readable as long; as text: " + text);
        }

        return res;
    }

    /// <summary>GET /diagnostics/large: reads a 40-row result (the typed-column path of the host) with a nullable integer column, a blob column with nulls, a column mixing integers and reals, and integers beyond int32.</summary>
    [CloudflareWorker("LargeDiagnostics")]
    public async Task<LargeSummary> Large([HttpRoute("GET", "diagnostics/large")] WorkerRequest req, WorkerContext context)
    {
        var raw = await env.Db.Prepare(
            """
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
            SELECT i,
                   CASE WHEN i % 3 = 0 THEN NULL ELSE i END AS maybe,
                   CASE WHEN i % 2 = 0 THEN i + 0.25 ELSE i END AS mixed,
                   CASE WHEN i % 4 = 0 THEN NULL ELSE x'0102ff' END AS blob,
                   i * 3000000000 AS big
            FROM n
            """).RawAsync(columnNames: true, context.CancellationToken);
        int nullMaybe = 0, blobs = 0, nullBlobs = 0, integers = 0, reals = 0;
        long sumMaybe = 0, bigMax = 0;
        string firstBlob = string.Empty;
        foreach (var row in raw.Rows)
        {
            if (row[1].Kind == D1ValueKind.Null) nullMaybe++;
            else sumMaybe += row[1].AsInt64();
            if (row[2].Kind == D1ValueKind.Integer) integers++;
            else reals++;
            if (row[3].Kind == D1ValueKind.Null) nullBlobs++;
            else
            {
                blobs++;
                if (firstBlob.Length == 0) firstBlob = Convert.ToHexString(row[3].AsBytes());
            }

            bigMax = Math.Max(bigMax, row[4].AsInt64());
        }

        return new LargeSummary(raw.Rows.Count, nullMaybe, sumMaybe, blobs, firstBlob, nullBlobs, integers, reals, bigMax);
    }

    /// <summary>
    /// DELETE /orders/{id}: an admin route guarded by the <c>X-Api-Key</c> header, compared with the <c>[Secret]</c> in constant time. Without the key (or with a wrong one) the answer is 401
    /// and nothing else is looked at; with it, 204 (or 404 for an unknown id). The log entry shows the secret as <c>[redacted]</c>.
    /// </summary>
    [CloudflareWorker("DeleteOrder")]
    public async Task<WorkerResponse> Delete([HttpRoute("DELETE", "orders/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        if (!ApiKey.Matches(req.Headers["x-api-key"], env.ApiToken))
        {
            logger.LogWarning("Rejected {Method} {Path}: the API key does not match {Key}", req.Method, req.Path, env.ApiToken);
            var denied = Reject(req, HttpStatusCode.Unauthorized, "A valid X-Api-Key header is required");
            denied.Headers.Set("www-authenticate", "ApiKey");
            return denied;
        }

        var deleted = await orders.DeleteAsync(id, context.CancellationToken);
        logger.LogInformation("Admin delete of order {OrderId} authorised with {Key}", id, env.ApiToken);
        return deleted ? req.CreateResponse(HttpStatusCode.NoContent) : Reject(req, HttpStatusCode.NotFound, "Order not found");
    }

    private static WorkerResponse Reject(WorkerRequest req, HttpStatusCode status, string title, string? detail = null)
    {
        var res = req.CreateResponse(status);
        res.WriteAsJson(new Problem(title, (int)status, detail));
        res.Headers.Set("content-type", "application/problem+json");
        return res;
    }
}
