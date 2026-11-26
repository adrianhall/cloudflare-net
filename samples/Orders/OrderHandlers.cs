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

    /// <summary>POST /orders: creates an order from a JSON body; 201 with a Location header.</summary>
    [CloudflareWorker("CreateOrder")]
    public async Task<WorkerResponse> Create([HttpRoute("POST", "orders")] WorkerRequest req, WorkerContext context)
    {
        var input = await req.ReadFromJsonAsync<NewOrder>();
        if (input is null || string.IsNullOrWhiteSpace(input.Customer)) return Reject(req, HttpStatusCode.BadRequest, "customer is required");
        if (input.AmountCents is < 0 or > OrderService.MaxAmountCents) return Reject(req, HttpStatusCode.BadRequest, "amountCents must be between 0 and 2^53 - 1");
        var id = await orders.CreateAsync(input, context.CancellationToken);
        var res = req.CreateResponse(HttpStatusCode.Created);
        res.Headers.Set("location", "/orders/" + id);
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

    /// <summary>GET /diagnostics/secret: proves the Worker can read its <c>[Secret]</c> without ever returning or logging the value (the log shows the redacted marker).</summary>
    [CloudflareWorker("SecretDiagnostics")]
    public SecretInfo SecretDiagnostics([HttpRoute("GET", "diagnostics/secret")] WorkerRequest req)
    {
        logger.LogInformation("Reading the API token {Token}", env.ApiToken);
        var value = env.ApiToken.Reveal();
        long checksum = 0;
        foreach (var c in value) checksum += c;
        return new SecretInfo(value.Length, checksum);
    }

    private static WorkerResponse Reject(WorkerRequest req, HttpStatusCode status, string title, string? detail = null)
    {
        var res = req.CreateResponse(status);
        res.WriteAsJson(new Problem(title, (int)status, detail));
        res.Headers.Set("content-type", "application/problem+json");
        return res;
    }
}
