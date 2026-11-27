namespace CfApp.Worker.Workflows;

/// <summary>
/// A workflow: durable steps whose results the platform stores. <c>RunAsync</c> is executed again from the start after an eviction, so everything outside a step must be
/// deterministic (analyzers CFW0002, CFW0005, CFW0019, CFW0020).
/// </summary>
[Workflow]
public partial class OrderWorkflow(ILogger<OrderWorkflow> logger) : Workflow<OrderInput, OrderResult>
{
    /// <inheritdoc/>
    public override async Task<OrderResult> RunAsync(WorkflowEvent<OrderInput> evt, WorkflowStep step)
    {
        var reservation = await step.DoAsync("reserve", () =>
        {
            logger.LogInformation("Reserving {Quantity} of {Sku}", evt.Payload.Quantity, evt.Payload.Sku);
            return Task.FromResult($"{evt.Payload.Sku}:{evt.Payload.Quantity}");
        });

        await step.SleepAsync("settle", TimeSpan.FromSeconds(1));

        return new OrderResult(evt.InstanceId, reservation);
    }
}
