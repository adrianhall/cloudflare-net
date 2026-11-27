using System.Net;

namespace Orders;

/// <summary>The fulfilment side of the API: ship an order (the workflow's event), read its status, and the queue consumer of "order placed".</summary>
public class FulfilmentHandlers(Env env, ILogger<FulfilmentHandlers> logger)
{
    /// <summary>How long a workflow waits for the "shipped" event unless the order says otherwise: a day.</summary>
    public const int DefaultShipWithinSeconds = 24 * 60 * 60;

    /// <summary>The workflow instance of an order.</summary>
    public static string InstanceId(long orderId) => "order-" + orderId.ToString(System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>POST /orders/{id}/ship?carrier=ups: sends the "shipped" event to the order's workflow (202; 404 for an unknown order).</summary>
    [CloudflareWorker("ShipOrder")]
    public async Task<WorkerResponse> Ship([HttpRoute("POST", "orders/{id:long}/ship")] WorkerRequest req, long id, WorkerContext context)
    {
        var exists = await env.Db.Prepare("SELECT COUNT(*) FROM orders WHERE id = ?1").Bind(id).FirstValueAsync<long>(context.CancellationToken) > 0;
        if (!exists) return Reject(req, HttpStatusCode.NotFound, "Order not found");
        var carrier = req.Query["carrier"] ?? "ups";
        await (await env.Fulfilment.GetAsync(InstanceId(id))).SendEventAsync("shipped", new Shipped(carrier));
        logger.LogInformation("Order {OrderId} handed to {Carrier}", id, carrier);
        return req.CreateResponse(HttpStatusCode.Accepted);
    }

    /// <summary>GET /orders/{id}/status: the status the workflow keeps, the workflow's own state and the recorded events (404 for an unknown order).</summary>
    [CloudflareWorker("OrderStatus")]
    public async Task<WorkerResponse> Status([HttpRoute("GET", "orders/{id:long}/status")] WorkerRequest req, long id, WorkerContext context)
    {
        var exists = await env.Db.Prepare("SELECT COUNT(*) FROM orders WHERE id = ?1").Bind(id).FirstValueAsync<long>(context.CancellationToken) > 0;
        if (!exists) return Reject(req, HttpStatusCode.NotFound, "Order not found");
        var row = await env.Db.Prepare("SELECT order_id, status, detail, updated_at FROM order_status WHERE order_id = ?1").Bind(id).FirstAsync<OrderStatusRow>(context.CancellationToken);
        var events = await env.Db.Prepare("SELECT id, order_id, kind, body, recorded_at FROM order_events WHERE order_id = ?1 ORDER BY id").Bind(id).AllAsync<OrderEventRow>(context.CancellationToken);
        var workflow = await (await env.Fulfilment.GetAsync(InstanceId(id))).StatusAsync();
        var res = req.CreateResponse();
        res.WriteAsJson(new OrderStatusView(id, row?.Status ?? "placed", row?.Detail, workflow.State.ToString(), events.Results.Select(e => e.Kind).ToList()));
        return res;
    }

    /// <summary>The consumer of the "order placed" queue: logs the message and records it in <c>order_events</c> (a thrown exception retries it).</summary>
    [CloudflareWorker("OrderPlacedConsumer")]
    public async Task OnOrderPlaced([QueueConsumer("order-events", MaxBatchSize = 10, MaxBatchTimeoutSeconds = 1, MaxRetries = 2)] QueueMessage<OrderPlaced> message, WorkerContext context)
    {
        var placed = message.Body;
        logger.LogInformation("Order placed: {OrderId} by {Customer} (their order number {Sequence})", placed.OrderId, placed.Customer, placed.Sequence);
        await env.Db.Prepare("INSERT INTO order_events (order_id, kind, body) VALUES (?1, 'placed', ?2)").Bind(placed.OrderId, $"{placed.Customer} #{placed.Sequence}").RunAsync(context.CancellationToken);
    }

    private static WorkerResponse Reject(WorkerRequest req, HttpStatusCode status, string title)
    {
        var res = req.CreateResponse(status);
        res.WriteAsJson(new Problem(title, (int)status, null));
        res.Headers.Set("content-type", "application/problem+json");
        return res;
    }
}
