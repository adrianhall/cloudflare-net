using System.ComponentModel;

namespace Cloudflare.Workers.Workflows;

/// <summary>Marks a partial class that derives from <see cref="Workflow{TIn, TOut}"/> as a Cloudflare Workflow; the generator exports the JavaScript entrypoint class (DEC-08).</summary>
[AttributeUsage(AttributeTargets.Class, AllowMultiple = false)]
public sealed class WorkflowAttribute : Attribute
{
    /// <summary>Gets or sets the platform workflow name. It defaults to the class name in kebab-case (<c>OrderWorkflow</c> becomes <c>order-workflow</c>) and the Worker name is put in front of it.</summary>
    public string? Name { get; init; }
}

/// <summary>Declares the binding of a workflow on an <c>[WorkerEnv]</c> property of type <see cref="WorkflowBinding{TWorkflow, TIn, TOut}"/>.</summary>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class WorkflowBindingAttribute : Attribute
{
    /// <summary>Gets or sets the env binding name; it defaults to the property name in UPPER_SNAKE_CASE.</summary>
    public string? Name { get; init; }
}

/// <summary>The event a workflow run starts with.</summary>
/// <typeparam name="T">The payload type.</typeparam>
/// <param name="Payload">The payload the instance was created with.</param>
/// <param name="Timestamp">When the instance was created.</param>
/// <param name="InstanceId">The id of the instance.</param>
public sealed record WorkflowEvent<T>(T Payload, DateTimeOffset Timestamp, string InstanceId);

/// <summary>The event a <see cref="WorkflowStep.WaitForEventAsync{T}"/> received.</summary>
/// <typeparam name="T">The payload type.</typeparam>
/// <param name="Payload">The payload.</param>
/// <param name="Type">The event type.</param>
/// <param name="Timestamp">When the event was sent.</param>
public sealed record WorkflowEventEnvelope<T>(T Payload, string Type, DateTimeOffset Timestamp);

/// <summary>How the delay between two attempts of a step grows.</summary>
public enum Backoff
{
    /// <summary>The same delay every time.</summary>
    Constant,

    /// <summary>The delay grows by the base delay each time.</summary>
    Linear,

    /// <summary>The delay doubles each time.</summary>
    Exponential,
}

/// <summary>The retry policy of a step; the same fields as the platform's step retry configuration.</summary>
/// <param name="Limit">The number of retries after the first attempt.</param>
/// <param name="Delay">The base delay.</param>
/// <param name="Backoff">How the delay grows.</param>
public sealed record RetryPolicy(int Limit, TimeSpan Delay, Backoff Backoff = Backoff.Exponential);

/// <summary>The configuration of a step. Without it the platform defaults apply: 5 retries, 10 s delay, exponential backoff, 10 minutes timeout.</summary>
public sealed record StepConfig
{
    /// <summary>Gets the retry policy, or <see langword="null"/> for the platform default.</summary>
    public RetryPolicy? Retries { get; init; }

    /// <summary>Gets the timeout of one attempt, or <see langword="null"/> for the platform default.</summary>
    public TimeSpan? Timeout { get; init; }
}

/// <summary>Builds the names of steps that run in a loop: a constant base plus a deterministic value.</summary>
public static class StepName
{
    /// <summary>Returns <c>base:value</c>.</summary>
    /// <param name="constantBase">A compile-time constant.</param>
    /// <param name="value">A value that is the same on every replay (workflow input, a loop index, a prior step result).</param>
    /// <returns>The step name.</returns>
    public static string For(string constantBase, long value) => constantBase + ":" + value.ToString(System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>Returns <c>base:value</c>.</summary>
    /// <param name="constantBase">A compile-time constant.</param>
    /// <param name="value">A value that is the same on every replay.</param>
    /// <returns>The step name.</returns>
    public static string For(string constantBase, string value) => constantBase + ":" + value;
}

/// <summary>Throw it from a step to fail the step at once, without the platform retrying it (the platform's <c>NonRetryableError</c>).</summary>
/// <param name="message">The message.</param>
public sealed class NonRetryableException(string message) : Exception(message)
{
}

/// <summary>A workflow operation failed: a step that ran out of retries, a result that is too large, a platform error. The name and message of the original error are kept.</summary>
public class WorkflowException : Exception
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message.</param>
    public WorkflowException(string message)
        : base(message)
    {
    }

    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message.</param>
    /// <param name="errorName">The name of the original error, if known.</param>
    public WorkflowException(string message, string? errorName)
        : base(message)
    {
        ErrorName = errorName;
    }

    /// <summary>Gets the name of the original error, if the platform reported one.</summary>
    public string? ErrorName { get; }
}

/// <summary>A <see cref="WorkflowStep.WaitForEventAsync{T}"/> timed out before an event of the type arrived.</summary>
/// <param name="message">The message.</param>
public sealed class WorkflowEventTimeoutException(string message) : WorkflowException(message, "WorkflowTimeoutError")
{
}

/// <summary>The states of a workflow instance.</summary>
public enum WorkflowState
{
    /// <summary>Waiting to start.</summary>
    Queued,

    /// <summary>Running.</summary>
    Running,

    /// <summary>Paused.</summary>
    Paused,

    /// <summary>Failed.</summary>
    Errored,

    /// <summary>Terminated.</summary>
    Terminated,

    /// <summary>Finished.</summary>
    Complete,

    /// <summary>Sleeping or waiting for an event.</summary>
    Waiting,

    /// <summary>Waiting for a step to end so it can pause.</summary>
    WaitingForPause,

    /// <summary>A state this library does not know.</summary>
    Unknown,
}

/// <summary>The status of a workflow instance.</summary>
/// <typeparam name="TOut">The output type.</typeparam>
/// <param name="State">The state.</param>
/// <param name="Output">The output once the instance is complete.</param>
/// <param name="ErrorName">The error name of an errored instance.</param>
/// <param name="ErrorMessage">The error message of an errored instance.</param>
public sealed record WorkflowStatus<TOut>(WorkflowState State, TOut? Output, string? ErrorName, string? ErrorMessage);

/// <summary>One instance of <see cref="WorkflowBinding{TWorkflow, TIn, TOut}.CreateBatchAsync"/>.</summary>
/// <typeparam name="T">The payload type.</typeparam>
/// <param name="Payload">The payload.</param>
/// <param name="Id">The instance id, or <see langword="null"/> for a generated one.</param>
public sealed record WorkflowCreateOptions<T>(T Payload, string? Id = null);

/// <summary>The type a generated workflow dispatcher constructs and runs. For generated code.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public abstract class WorkflowBase
{
    /// <summary>Runs the workflow from the host's values.</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <param name="timestampMs">When the instance was created, in Unix milliseconds.</param>
    /// <param name="payloadJson">The payload as JSON (<c>null</c> for none).</param>
    /// <param name="step">The step API of this run.</param>
    /// <returns>The output as JSON.</returns>
    public abstract Task<string> RunJsonAsync(string instanceId, double timestampMs, string payloadJson, WorkflowStep step);
}

/// <summary>
/// A durable workflow (spec §7.6). Derive a public partial class, mark it <see cref="WorkflowAttribute"/>, take the <c>Env</c> class by primary constructor, and override
/// <see cref="RunAsync"/>. The method is run again from the start after the instance was evicted: steps return their stored results, so code outside the steps must be
/// deterministic (analyzers CFW0002 and CFW0005).
/// </summary>
/// <typeparam name="TIn">The payload type; covered by a <c>JsonSerializerContext</c> unless it is a primitive.</typeparam>
/// <typeparam name="TOut">The output type; covered by a <c>JsonSerializerContext</c> unless it is a primitive.</typeparam>
public abstract class Workflow<TIn, TOut> : WorkflowBase
{
    /// <summary>Runs the workflow.</summary>
    /// <param name="evt">The event with the payload, the creation time and the instance id.</param>
    /// <param name="step">The steps.</param>
    /// <returns>The output of the instance.</returns>
    public abstract Task<TOut> RunAsync(WorkflowEvent<TIn> evt, WorkflowStep step);

    /// <inheritdoc/>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public sealed override async Task<string> RunJsonAsync(string instanceId, double timestampMs, string payloadJson, WorkflowStep step)
    {
        var payload = WorkflowJson.Read<TIn>(payloadJson);
        var evt = new WorkflowEvent<TIn>(payload, DateTimeOffset.FromUnixTimeMilliseconds((long)timestampMs), instanceId);
        var output = await RunAsync(evt, step).ConfigureAwait(false);
        return WorkflowJson.Write(output);
    }
}
