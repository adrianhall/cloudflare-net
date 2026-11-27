using System.ComponentModel;
using System.Globalization;
using System.Text;
using Cloudflare.Workers.DurableObjects;

namespace Cloudflare.Workers.Workflows;

/// <summary>
/// The client of a workflow binding: create and look up instances (spec §7.6, US-WF-05). Create it through the generated <c>Env</c>
/// (<c>[WorkflowBinding] public partial WorkflowBinding&lt;OrderWorkflow, OrderInput, OrderResult&gt; Orders { get; }</c>).
/// </summary>
/// <typeparam name="TWorkflow">The workflow class.</typeparam>
/// <typeparam name="TIn">The payload type.</typeparam>
/// <typeparam name="TOut">The output type.</typeparam>
public readonly struct WorkflowBinding<TWorkflow, TIn, TOut>
    where TWorkflow : Workflow<TIn, TOut>
{
    private readonly int _envHandle;
    private readonly string _binding;

    /// <summary>Initializes the binding. For generated code.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public WorkflowBinding(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    /// <summary>Creates an instance.</summary>
    /// <param name="payload">The payload of the instance.</param>
    /// <param name="id">The instance id; <see langword="null"/> for a generated one. An id can be used once.</param>
    /// <returns>The instance.</returns>
    public async ValueTask<WorkflowInstance<TOut>> CreateAsync(TIn payload, string? id = null)
    {
        var args = "{" + (id is null ? string.Empty : "\"id\":" + RpcJson.Quote(id) + ",") + "\"params\":" + WorkflowJson.Write(payload) + "}";
        var answer = await Client.CallAsync(_envHandle, _binding, "create", args).ConfigureAwait(false);
        return new WorkflowInstance<TOut>(_envHandle, _binding, RpcJson.Read<string>(answer));
    }

    /// <summary>Creates several instances at once.</summary>
    /// <param name="items">The payloads and optional ids.</param>
    /// <returns>The instances, in the order of <paramref name="items"/>.</returns>
    public async ValueTask<IReadOnlyList<WorkflowInstance<TOut>>> CreateBatchAsync(IEnumerable<WorkflowCreateOptions<TIn>> items)
    {
        ArgumentNullException.ThrowIfNull(items);
        var args = "[" + string.Join(",", items.Select(i => "{" + (i.Id is null ? string.Empty : "\"id\":" + RpcJson.Quote(i.Id) + ",") + "\"params\":" + WorkflowJson.Write(i.Payload) + "}")) + "]";
        var ids = RpcArgs.Parse(await Client.CallAsync(_envHandle, _binding, "createBatch", args).ConfigureAwait(false));
        var list = new List<WorkflowInstance<TOut>>(ids.Count);
        for (var i = 0; i < ids.Count; i++) list.Add(new WorkflowInstance<TOut>(_envHandle, _binding, RpcJson.Read<string>(ids.Token(i))));
        return list;
    }

    /// <summary>Looks up an instance.</summary>
    /// <param name="id">The instance id.</param>
    /// <returns>The instance.</returns>
    /// <exception cref="WorkflowException">There is no such instance.</exception>
    public async ValueTask<WorkflowInstance<TOut>> GetAsync(string id)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        var answer = await Client.CallAsync(_envHandle, _binding, "get", "{\"id\":" + RpcJson.Quote(id) + "}").ConfigureAwait(false);
        return new WorkflowInstance<TOut>(_envHandle, _binding, RpcJson.Read<string>(answer));
    }
}

/// <summary>One workflow instance.</summary>
/// <typeparam name="TOut">The output type.</typeparam>
public sealed class WorkflowInstance<TOut>
{
    private readonly int _envHandle;
    private readonly string _binding;

    internal WorkflowInstance(int envHandle, string binding, string id)
    {
        _envHandle = envHandle;
        _binding = binding;
        Id = id;
    }

    /// <summary>Gets the instance id.</summary>
    public string Id { get; }

    /// <summary>Reads the status.</summary>
    /// <returns>The state, the output of a complete instance and the error of an errored one.</returns>
    public async ValueTask<WorkflowStatus<TOut>> StatusAsync()
    {
        var parts = RpcArgs.Parse(await Operation("status").ConfigureAwait(false));
        var state = ParseState(RpcJson.Read<string>(parts.Token(0)));
        var output = state == WorkflowState.Complete && parts.Token(1) != "null" ? WorkflowJson.Read<TOut>(parts.Token(1)) : default;
        return new WorkflowStatus<TOut>(state, output, parts.Token(2) == "null" ? null : RpcJson.Read<string>(parts.Token(2)), parts.Token(3) == "null" ? null : RpcJson.Read<string>(parts.Token(3)));
    }

    /// <summary>Pauses the instance.</summary>
    /// <returns>A task that completes when the platform accepted the request.</returns>
    public async ValueTask PauseAsync() => await Operation("pause").ConfigureAwait(false);

    /// <summary>Resumes a paused instance.</summary>
    /// <returns>A task that completes when the platform accepted the request.</returns>
    public async ValueTask ResumeAsync() => await Operation("resume").ConfigureAwait(false);

    /// <summary>Terminates the instance.</summary>
    /// <returns>A task that completes when the platform accepted the request.</returns>
    public async ValueTask TerminateAsync() => await Operation("terminate").ConfigureAwait(false);

    /// <summary>Starts the instance again from the beginning.</summary>
    /// <returns>A task that completes when the platform accepted the request.</returns>
    public async ValueTask RestartAsync() => await Operation("restart").ConfigureAwait(false);

    /// <summary>Sends an event that a <see cref="WorkflowStep.WaitForEventAsync{T}"/> of the instance receives.</summary>
    /// <typeparam name="T">The payload type.</typeparam>
    /// <param name="type">The event type.</param>
    /// <param name="payload">The payload.</param>
    /// <returns>A task that completes when the platform accepted the event.</returns>
    public async ValueTask SendEventAsync<T>(string type, T payload)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(type);
        await Client.CallAsync(_envHandle, _binding, "sendEvent", "{\"id\":" + RpcJson.Quote(Id) + ",\"type\":" + RpcJson.Quote(type) + ",\"payload\":" + WorkflowJson.Write(payload) + "}").ConfigureAwait(false);
    }

    private Task<string> Operation(string op) => Client.CallAsync(_envHandle, _binding, op, "{\"id\":" + RpcJson.Quote(Id) + "}");

    private static WorkflowState ParseState(string state) => state switch
    {
        "queued" => WorkflowState.Queued,
        "running" => WorkflowState.Running,
        "paused" => WorkflowState.Paused,
        "errored" => WorkflowState.Errored,
        "terminated" => WorkflowState.Terminated,
        "complete" => WorkflowState.Complete,
        "waiting" => WorkflowState.Waiting,
        "waitingForPause" => WorkflowState.WaitingForPause,
        _ => WorkflowState.Unknown,
    };
}

internal static class Client
{
    internal static async Task<string> CallAsync(int envHandle, string binding, string op, string argsJson)
    {
        try
        {
            return await HostBridge.Current.WorkflowClientAsync(envHandle, binding, op, argsJson).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not WorkflowException and not OperationCanceledException)
        {
            throw WorkflowStep.MapError(e.Message);
        }
    }
}
