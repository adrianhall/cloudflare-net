using Cloudflare.Workers.Http;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>
/// The base of a Durable Object. The base constructor takes only the platform state (DEC-72): an object that uses bindings takes <c>Env</c> by primary
/// constructor, for example <c>partial class Counter(DurableObjectState state, Env env) : DurableObject(state)</c>. Public instance methods that return
/// <c>void</c>, <c>Task</c>, <c>ValueTask</c>, <c>T</c> or a task of <c>T</c> are the RPC surface.
/// </summary>
public abstract class DurableObject
{
    private Task? _init;

    /// <summary>Initializes the object.</summary>
    /// <param name="state">The platform state.</param>
    protected DurableObject(DurableObjectState state)
    {
        ArgumentNullException.ThrowIfNull(state);
        State = state;
    }

    /// <summary>Gets the platform state: id, storage, alarms.</summary>
    protected DurableObjectState State { get; }

    /// <summary>
    /// Runs once per object, before the first event: a lock-protected ready promise that every event awaits (DEC-74). It never runs under the platform's
    /// <c>blockConcurrencyWhile</c>. If it throws, the event fails and the next event tries again, so it must be idempotent: it is re-run from the start after a failure, and the effects of the failed attempt stay
    /// (use <c>CREATE TABLE IF NOT EXISTS</c>, <c>INSERT OR IGNORE</c> and similar).
    /// </summary>
    /// <returns>A task that completes when the object is ready.</returns>
    protected virtual ValueTask OnInitAsync() => ValueTask.CompletedTask;

    /// <summary>Handles an HTTP request forwarded to the object (<c>stub.FetchAsync</c>). The default answers 404.</summary>
    /// <param name="request">The request.</param>
    /// <returns>The response.</returns>
    public virtual ValueTask<WorkerResponse> FetchAsync(WorkerRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        return ValueTask.FromResult(request.CreateResponse(System.Net.HttpStatusCode.NotFound));
    }

    /// <summary>Handles the alarm set with <see cref="DurableObjectStorage.SetAlarmAsync"/>. If it throws the platform retries it.</summary>
    /// <param name="info">Retry information.</param>
    /// <returns>A task that completes when the alarm was handled.</returns>
    public virtual ValueTask AlarmAsync(AlarmInfo info) => ValueTask.CompletedTask;

    internal Task EnsureInitializedAsync()
    {
        if (_init is { IsFaulted: false, IsCanceled: false }) return _init;
        return _init = RunInitAsync();
    }

    private async Task RunInitAsync() => await OnInitAsync().ConfigureAwait(false);
}

/// <summary>The platform state of a Durable Object.</summary>
public sealed class DurableObjectState
{
    internal DurableObjectState(int handle)
    {
        Handle = handle;
        Storage = new DurableObjectStorage(handle);
    }

    internal int Handle { get; }

    /// <summary>Gets the object's storage.</summary>
    public DurableObjectStorage Storage { get; }

    /// <summary>Gets the platform's id string of this object (64 hex digits).</summary>
    public string Id => HostBridge.Current.DoStateId(Handle);

    /// <summary>
    /// Runs <paramref name="callback"/>. The host has already guaranteed that the .NET runtime is ready before any event reaches the object, and it never
    /// wraps a managed call in the platform's <c>blockConcurrencyWhile</c> (it would hang, DEC-74), so this simply awaits the callback.
    /// </summary>
    /// <param name="callback">The initialisation to run.</param>
    /// <returns>A task that completes with the callback.</returns>
    public async ValueTask BlockConcurrencyWhileAsync(Func<ValueTask> callback)
    {
        ArgumentNullException.ThrowIfNull(callback);
        await callback().ConfigureAwait(false);
    }

    /// <summary>Keeps the object's work alive after the event returned. The host already keeps the context alive until the runtime is idle, so this only observes the task.</summary>
    /// <param name="task">The task.</param>
    public void WaitUntil(Task task) => ArgumentNullException.ThrowIfNull(task);
}
