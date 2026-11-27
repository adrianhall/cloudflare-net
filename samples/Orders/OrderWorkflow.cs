namespace Orders;

/// <summary>
/// The fulfilment of one order: reserve, charge (simulated, retried), wait for the "shipped" event with a timeout, complete. Every step records its status in D1
/// (<c>order_status</c>, with a row in <c>order_events</c>), so <c>GET /orders/{id}/status</c> can show the progress. <c>RunAsync</c> is executed again after an eviction while
/// finished steps return their stored results: everything outside a step is deterministic.
/// </summary>
[Workflow]
public partial class OrderWorkflow(Env env, ILogger<OrderWorkflow> logger) : Workflow<OrderFlowInput, OrderOutcome>
{
    /// <summary>The simulated card limit: a charge above it is refused for good.</summary>
    public const long ChargeLimitCents = 1_000_000;

    // The simulated gateway: a customer whose name starts with "flaky" is declined on the first attempt (the step's retry policy then succeeds). Attempts are per isolate:
    // this is a demonstration of retries, not state the workflow relies on.
#pragma warning disable CFW0014
    private static readonly Dictionary<long, int> s_attempts = [];
#pragma warning restore CFW0014

    /// <summary>Forgets the simulated gateway's attempts (the unit tests reuse order ids across tests; a deployed isolate never needs it).</summary>
    public static void ResetGateway() => s_attempts.Clear();

    private static readonly StepConfig ChargeRetries = new() { Retries = new RetryPolicy(Limit: 3, Delay: TimeSpan.FromMilliseconds(100), Backoff: Backoff.Constant), Timeout = TimeSpan.FromSeconds(30) };

    /// <inheritdoc/>
    public override async Task<OrderOutcome> RunAsync(WorkflowEvent<OrderFlowInput> evt, WorkflowStep step)
    {
        var input = evt.Payload;

        await step.DoAsync("reserve", async () =>
        {
            await SetStatusAsync(input.OrderId, "reserved", null);
            return input.OrderId;
        });

        try
        {
            await step.DoAsync("charge", ChargeRetries, async () =>
            {
                var attempt = s_attempts[input.OrderId] = s_attempts.GetValueOrDefault(input.OrderId) + 1;
                if (input.Customer.StartsWith("flaky", StringComparison.OrdinalIgnoreCase) && attempt == 1) throw new InvalidOperationException("the payment gateway declined the first attempt");
                if (input.AmountCents > ChargeLimitCents) throw new NonRetryableException($"{input.AmountCents} cents is over the card limit of {ChargeLimitCents}");
                await SetStatusAsync(input.OrderId, "charged", $"attempt {attempt}");
                return "ch-" + input.OrderId;
            });
        }
        catch (WorkflowException e)
        {
            await step.DoAsync("payment-failed", async () =>
            {
                await SetStatusAsync(input.OrderId, "payment-failed", e.Message);
                return 0;
            });
            return new OrderOutcome(input.OrderId, "payment-failed", null);
        }

        string? carrier = null;
        try
        {
            var shipped = await step.WaitForEventAsync<Shipped>("await-shipment", "shipped", TimeSpan.FromSeconds(input.ShipWithinSeconds));
            carrier = shipped.Payload.Carrier;
        }
        catch (WorkflowEventTimeoutException)
        {
            await step.DoAsync("shipping-timeout", async () =>
            {
                await SetStatusAsync(input.OrderId, "shipping-timeout", $"not shipped within {input.ShipWithinSeconds} s");
                return 0;
            });
            return new OrderOutcome(input.OrderId, "shipping-timeout", null);
        }

        await step.DoAsync("complete", async () =>
        {
            await SetStatusAsync(input.OrderId, "completed", carrier);
            return 0;
        });
        return new OrderOutcome(input.OrderId, "completed", carrier);
    }

    private async Task SetStatusAsync(long orderId, string status, string? detail)
    {
        await env.Db.BatchAsync(
        [
            env.Db.Prepare("INSERT INTO order_status (order_id, status, detail) VALUES (?1, ?2, ?3) ON CONFLICT(order_id) DO UPDATE SET status = excluded.status, detail = excluded.detail, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')").Bind(orderId, status, detail),
            env.Db.Prepare("INSERT INTO order_events (order_id, kind, body) VALUES (?1, ?2, ?3)").Bind(orderId, "status:" + status, detail),
        ]);
        logger.LogInformation("Order {OrderId} is {Status}", orderId, status);
    }
}
