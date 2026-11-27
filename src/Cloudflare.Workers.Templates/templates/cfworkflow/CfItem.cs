using System.Text.Json.Serialization;

namespace CfNamespace;

/// <summary>What starts the workflow.</summary>
public sealed record CfInput(string Id);

/// <summary>What the workflow returns.</summary>
public sealed record CfOutput(string Instance, string Result);

/// <summary>JSON metadata of the workflow's input and output (source generation only, CFW0006).</summary>
[JsonSerializable(typeof(CfInput))]
[JsonSerializable(typeof(CfOutput))]
public partial class CfItemJson : JsonSerializerContext;

/// <summary>
/// A workflow: durable steps whose results the platform stores. <c>RunAsync</c> is executed again from the start after an eviction, so everything outside a step must be
/// deterministic (analyzers CFW0002, CFW0005, CFW0019, CFW0020).
/// </summary>
[Workflow]
public partial class CfItem : Workflow<CfInput, CfOutput>
{
    /// <inheritdoc/>
    public override async Task<CfOutput> RunAsync(WorkflowEvent<CfInput> evt, WorkflowStep step)
    {
        var result = await step.DoAsync("work", () => Task.FromResult("done:" + evt.Payload.Id));
        return new CfOutput(evt.InstanceId, result);
    }
}
