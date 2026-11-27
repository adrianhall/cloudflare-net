using System.ComponentModel;
using System.Globalization;
using System.Text;
using Cloudflare.Workers.DurableObjects;

namespace Cloudflare.Workers.Workflows;

/// <summary>
/// The steps of one workflow run (spec §7.6). A step is a unit of work whose result the platform stores: when the run is started again after an eviction, a step that
/// finished returns its stored result without running its body. The step names are the keys, so they are compile-time constants (CFW0005); loops use <see cref="StepName.For(string, long)"/>.
/// </summary>
public sealed class WorkflowStep
{
    /// <summary>The callbacks of steps in flight, by id. An entry is removed when its step completes or fails. A step the isolate never resumes (the platform abandoned the run) would stay: entries older than <see cref="CallbackTtl"/> are dropped on the next registration, an isolate does not live that long.</summary>
    private static readonly Dictionary<int, (Func<Task<string>> Body, long RegisteredAt)> s_callbacks = [];
    private static readonly TimeSpan CallbackTtl = TimeSpan.FromHours(24);
    private static int s_nextCallback;
    private readonly int _handle;

    internal WorkflowStep(int handle) => _handle = handle;

    /// <summary>Creates the steps of a run from the host's handle. For the entry point and the test kit.</summary>
    /// <param name="handle">The host handle of the platform step object.</param>
    /// <returns>The steps.</returns>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public static WorkflowStep Create(int handle) => new(handle);

    /// <summary>Runs <paramref name="body"/> as a durable step and returns its result.</summary>
    /// <typeparam name="T">The result type: a primitive or a type covered by a <c>JsonSerializerContext</c>; at most 1 MiB as JSON.</typeparam>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="body">The work. A <see cref="NonRetryableException"/> fails the step at once; any other exception is retried as the configuration says.</param>
    /// <param name="config">Retries and timeout; <see langword="null"/> for the platform defaults (5 retries, 10 s, exponential, 10 minutes).</param>
    /// <returns>The result of the step.</returns>
    /// <exception cref="WorkflowException">The step failed after its retries.</exception>
    public async Task<T> DoAsync<T>(string name, Func<Task<T>> body, StepConfig? config = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ArgumentNullException.ThrowIfNull(body);
        var json = await RunStepAsync(name, config, async () =>
        {
            var json = WorkflowJson.Write(await body().ConfigureAwait(false));
            if (Encoding.UTF8.GetByteCount(json) > WorkflowJson.MaxStepResultBytes) throw new NonRetryableException($"The result of step '{name}' is larger than 1 MiB.");
            return json;
        }).ConfigureAwait(false);
        return WorkflowJson.Read<T>(json);
    }

    /// <summary>Runs <paramref name="body"/> as a durable step and returns its result; the configuration comes first.</summary>
    /// <typeparam name="T">The result type.</typeparam>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="config">Retries and timeout.</param>
    /// <param name="body">The work.</param>
    /// <returns>The result of the step.</returns>
    public Task<T> DoAsync<T>(string name, StepConfig config, Func<Task<T>> body) => DoAsync(name, body, config);

    /// <summary>Runs <paramref name="body"/> as a durable step that returns nothing.</summary>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="body">The work.</param>
    /// <param name="config">Retries and timeout.</param>
    /// <returns>A task that completes when the step is done.</returns>
    public async Task DoAsync(string name, Func<Task> body, StepConfig? config = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ArgumentNullException.ThrowIfNull(body);
        await RunStepAsync(name, config, async () =>
        {
            await body().ConfigureAwait(false);
            return "null";
        }).ConfigureAwait(false);
    }

    /// <summary>Sleeps without using compute. The sleep is durable: after an eviction the run continues when the time is up.</summary>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="duration">How long to sleep.</param>
    /// <returns>A task that completes when the sleep is over.</returns>
    public async Task SleepAsync(string name, TimeSpan duration)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        await CallAsync("sleep", name, ((long)duration.TotalMilliseconds).ToString(CultureInfo.InvariantCulture), 0).ConfigureAwait(false);
    }

    /// <summary>Sleeps until a point in time.</summary>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="when">When to wake up.</param>
    /// <returns>A task that completes at that time.</returns>
    public async Task SleepUntilAsync(string name, DateTimeOffset when)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        await CallAsync("sleepUntil", name, when.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture), 0).ConfigureAwait(false);
    }

    /// <summary>Waits for an event of <paramref name="type"/> that a client sends with <see cref="WorkflowInstance{TOut}.SendEventAsync{T}"/>.</summary>
    /// <typeparam name="T">The payload type.</typeparam>
    /// <param name="name">The step name, a compile-time constant.</param>
    /// <param name="type">The event type.</param>
    /// <param name="timeout">How long to wait; <see langword="null"/> for the platform default (24 hours).</param>
    /// <returns>The event.</returns>
    /// <exception cref="WorkflowEventTimeoutException">No event arrived in time.</exception>
    public async Task<WorkflowEventEnvelope<T>> WaitForEventAsync<T>(string name, string type, TimeSpan? timeout = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ArgumentException.ThrowIfNullOrWhiteSpace(type);
        var args = "{\"type\":" + RpcJson.Quote(type) + (timeout is { } t ? ",\"timeout\":" + ((long)t.TotalMilliseconds).ToString(CultureInfo.InvariantCulture) : string.Empty) + "}";
        var answer = RpcArgs.Parse(await CallAsync("waitForEvent", name, args, 0).ConfigureAwait(false));
        return new WorkflowEventEnvelope<T>(
            WorkflowJson.Read<T>(answer.Token(0)),
            RpcJson.Read<string>(answer.Token(1)),
            DateTimeOffset.FromUnixTimeMilliseconds(RpcJson.Read<long>(answer.Token(2))));
    }

    /// <summary>Runs a stored callback for the host; the callbacks of <see cref="DoAsync{T}(string, Func{Task{T}}, StepConfig?)"/> are looked up by id. For the entry point.</summary>
    /// <param name="callbackId">The id the callback was registered under.</param>
    /// <returns>The frame: <c>ok\n&lt;json&gt;</c>, <c>err\n&lt;name&gt;\n&lt;message&gt;</c> or <c>nonretryable\n&lt;name&gt;\n&lt;message&gt;</c>.</returns>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public static async Task<string> RunCallbackAsync(int callbackId)
    {
        Func<Task<string>>? callback = null;
        lock (s_callbacks)
        {
            if (s_callbacks.TryGetValue(callbackId, out var entry)) callback = entry.Body;
        }

        if (callback is null) return "err\nInvalidOperationException\nThe step callback " + callbackId.ToString(CultureInfo.InvariantCulture) + " is not registered (the run it belonged to has ended).";
        try
        {
            return "ok\n" + await callback().ConfigureAwait(false);
        }
        catch (NonRetryableException e)
        {
            return "nonretryable\n" + e.GetType().Name + "\n" + e.Message;
        }
        catch (Exception e)
        {
            return "err\n" + e.GetType().Name + "\n" + e.Message;
        }
    }

    private async Task<string> RunStepAsync(string name, StepConfig? config, Func<Task<string>> body)
    {
        int id;
        lock (s_callbacks)
        {
            id = ++s_nextCallback;
            var now = Environment.TickCount64;
            foreach (var stale in s_callbacks.Where(c => now - c.Value.RegisteredAt > CallbackTtl.TotalMilliseconds).Select(c => c.Key).ToList()) s_callbacks.Remove(stale);
            s_callbacks[id] = (body, now);
        }

        try
        {
            return await CallAsync("do", name, ConfigJson(config), id).ConfigureAwait(false);
        }
        finally
        {
            lock (s_callbacks) s_callbacks.Remove(id);
        }
    }

    private async Task<string> CallAsync(string op, string name, string argsJson, int callbackId)
    {
        try
        {
            return await HostBridge.Current.WorkflowStepAsync(_handle, op, name, argsJson, callbackId).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not WorkflowException and not OperationCanceledException)
        {
            throw MapError(e.Message);
        }
    }

    /// <summary>Maps the host's <c>CFW:wf:&lt;ErrorName&gt;: message</c> text to the exception the caller sees.</summary>
    internal static WorkflowException MapError(string message)
    {
        const string Prefix = "CFW:wf:";
        var at = message.IndexOf(Prefix, StringComparison.Ordinal);
        if (at < 0) return new WorkflowException(message);
        var rest = message[(at + Prefix.Length)..];
        var colon = rest.IndexOf(": ", StringComparison.Ordinal);
        var name = colon > 0 ? rest[..colon] : null;
        var text = colon > 0 ? rest[(colon + 2)..] : rest;
        return name == "WorkflowTimeoutError" ? new WorkflowEventTimeoutException(text) : new WorkflowException(text, name);
    }

    private static string ConfigJson(StepConfig? config)
    {
        if (config is null) return "{}";
        var sb = new StringBuilder("{");
        if (config.Retries is { } r)
        {
            sb.Append("\"retries\":{\"limit\":").Append(r.Limit.ToString(CultureInfo.InvariantCulture))
              .Append(",\"delay\":").Append(((long)r.Delay.TotalMilliseconds).ToString(CultureInfo.InvariantCulture))
              .Append(",\"backoff\":\"").Append(r.Backoff.ToString().ToLowerInvariant()).Append("\"}");
        }

        if (config.Timeout is { } t) sb.Append(sb.Length > 1 ? "," : string.Empty).Append("\"timeout\":").Append(((long)t.TotalMilliseconds).ToString(CultureInfo.InvariantCulture));
        return sb.Append('}').ToString();
    }
}
