using System.Globalization;
using System.Text.Json;
using Cloudflare.Workers.Internal;
using Cloudflare.Workers.Workflows;

namespace Cloudflare.Workers.Testing;

/// <summary>What the simulator recorded about one step of an instance.</summary>
/// <param name="Name">The step name.</param>
/// <param name="Kind"><c>do</c>, <c>sleep</c>, <c>sleepUntil</c> or <c>waitForEvent</c>.</param>
/// <param name="Attempts">How often the body ran (a failed attempt counts), 0 for a step that is not a <c>do</c>.</param>
/// <param name="Delays">The retry delays the platform would have waited, in order (the simulator never waits).</param>
/// <param name="ResultJson">The stored result, or <see langword="null"/> while the step has none.</param>
/// <param name="Replays">How often the stored result was returned without running the step again (re-execution after an eviction).</param>
public sealed record WorkflowStepRecord(string Name, string Kind, int Attempts, IReadOnlyList<TimeSpan> Delays, string? ResultJson, int Replays);

/// <summary>
/// The simulated Workflows runtime of the test kit (spec §14.2, UT-WF-STEP): it runs a workflow's <c>RunAsync</c> against the real step API, stores step results by name,
/// retries failing steps as the <see cref="StepConfig"/> says (it records the delays and never waits), delivers events, and can "evict" an instance: the run is started again
/// from the beginning and every finished step returns its stored result without running its body, exactly as after a hibernation on the platform.
/// Differences from the platform: sleeps end at once (virtual time), nothing runs in parallel with the test thread, and a step timeout is a real timer.
/// </summary>
public sealed class WorkflowSimulator
{
    private readonly Dictionary<string, Instance> _instances = [];
    private readonly Dictionary<string, (int Times, string Message)> _failures = [];
    private readonly Dictionary<string, string> _mockedResults = [];
    private int _nextId;
    private static int s_nextStepHandle;
    private static readonly Dictionary<int, (WorkflowSimulator Simulator, Instance Instance, int Generation)> s_stepHandles = [];

    /// <summary>Creates a simulator; it is bound to a workflow class when it is given to <see cref="TestEnv.WithWorkflow{TWorkflow}"/>.</summary>
    public WorkflowSimulator()
    {
    }

    internal string FullName { get; private set; } = string.Empty;

    internal int EnvHandle { get; private set; }

    internal void Bind(string fullName, int envHandle)
    {
        FullName = fullName;
        EnvHandle = envHandle;
    }

    internal static Task<string> StepAsync(int stepHandle, string op, string name, string argsJson, int callbackId)
    {
        (WorkflowSimulator simulator, _, _) = s_stepHandles.TryGetValue(stepHandle, out var entry) ? entry : throw new InvalidOperationException($"The workflow step handle {stepHandle} is not known (the run has ended).");
        return simulator.StepAsync(entry.Instance, entry.Generation, op, name, argsJson, callbackId);
    }

    /// <summary>Gets the virtual time: sleeps advance it by their duration.</summary>
    public DateTimeOffset Now { get; private set; } = new(2026, 11, 26, 12, 0, 0, TimeSpan.Zero);

    /// <summary>Makes the body of a step fail <paramref name="times"/> times (as <c>mockStepError</c>): the failures count as attempts and are retried as configured.</summary>
    /// <param name="stepName">The step name.</param>
    /// <param name="times">How many attempts fail.</param>
    /// <param name="message">The error message.</param>
    public void FailStep(string stepName, int times, string message = "failed on purpose") => _failures[stepName] = (times, message);

    /// <summary>Gives a step a result without running its body (as <c>mockStepResult</c>).</summary>
    /// <param name="stepName">The step name.</param>
    /// <param name="json">The result as JSON.</param>
    public void MockStepResult(string stepName, string json) => _mockedResults[stepName] = json;

    /// <summary>Lists what was recorded about the steps of an instance, in the order they started.</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <returns>The step records.</returns>
    public IReadOnlyList<WorkflowStepRecord> Steps(string instanceId) => Find(instanceId).Steps.Select(s => s.ToRecord()).ToList();

    /// <summary>Gets the number of times the run of an instance was started (1 plus the evictions).</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <returns>The number of runs.</returns>
    public int Runs(string instanceId) => Find(instanceId).Generation;

    /// <summary>Evicts an instance: the current run is abandoned where it waits and a new run starts from the beginning, replaying the stored step results.</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <returns>A task that completes when the new run has settled (finished, failed or waiting).</returns>
    public async Task EvictAsync(string instanceId)
    {
        var instance = Find(instanceId);
        instance.Waiter = null;
        Start(instance);
        await SettledAsync(instanceId).ConfigureAwait(false);
    }

    /// <summary>Makes the wait of an instance end with the timeout error (as <c>forceEventTimeout</c>).</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <returns>A task that completes when the run has settled again.</returns>
    public async Task ForceEventTimeoutAsync(string instanceId)
    {
        var instance = Find(instanceId);
        var waiter = instance.Waiter ?? throw new InvalidOperationException($"The instance '{instanceId}' is not waiting for an event.");
        instance.Waiter = null;
        waiter.Completion.TrySetException(new InvalidOperationException("CFW:wf:WorkflowTimeoutError: The event did not arrive in time (forced by the test)."));
        await SettledAsync(instanceId).ConfigureAwait(false);
    }

    /// <summary>Waits until the run of an instance has finished or waits for an event.</summary>
    /// <param name="instanceId">The instance id.</param>
    /// <param name="timeout">How long to wait at most; five seconds when <see langword="null"/>.</param>
    /// <returns>A task that completes when the run has settled.</returns>
    public async Task SettledAsync(string instanceId, TimeSpan? timeout = null)
    {
        var instance = Find(instanceId);
        var deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(5));
        while (instance.State == "running" && instance.Waiter is null && DateTime.UtcNow < deadline) await Task.Delay(1).ConfigureAwait(false);
        if (instance.State == "running" && instance.Waiter is null) throw new TimeoutException($"The instance '{instanceId}' did not settle in time.");
    }

    // ---------------------------------------------------------------- client operations

    internal async Task<string> ClientAsync(string op, string argsJson)
    {
        using var document = JsonDocument.Parse(argsJson);
        var a = document.RootElement;
        switch (op)
        {
            case "create":
                return Quote(Create(a).Id);
            case "createBatch":
                return "[" + string.Join(",", a.EnumerateArray().Select(x => Quote(Create(x).Id))) + "]";
            case "get":
                return Quote(Find(a.GetProperty("id").GetString()!).Id);
            case "status":
                var i = Find(a.GetProperty("id").GetString()!);
                return "[" + Quote(i.State) + "," + (i.State == "complete" ? i.OutputJson ?? "null" : "null") + "," + (i.ErrorName is null ? "null" : Quote(i.ErrorName)) + "," + (i.ErrorMessage is null ? "null" : Quote(i.ErrorMessage)) + "]";
            case "pause":
                Find(a.GetProperty("id").GetString()!).Paused = true;
                return "null";
            case "resume":
                Find(a.GetProperty("id").GetString()!).Paused = false;
                return "null";
            case "terminate":
                var t = Find(a.GetProperty("id").GetString()!);
                t.State = "terminated";
                t.Generation++;
                t.Waiter?.Completion.TrySetException(new InvalidOperationException("CFW:wf:Error: the instance was terminated"));
                t.Waiter = null;
                return "null";
            case "restart":
                var r = Find(a.GetProperty("id").GetString()!);
                r.Memo.Clear();
                r.Steps.Clear();
                r.Events.Clear();
                r.OutputJson = null;
                r.ErrorName = r.ErrorMessage = null;
                Start(r);
                return "null";
            case "sendEvent":
                var e = Find(a.GetProperty("id").GetString()!);
                var type = a.GetProperty("type").GetString()!;
                var payload = a.GetProperty("payload").GetRawText();
                if (e.Waiter is { } waiter && waiter.Type == type)
                {
                    e.Waiter = null;
                    waiter.Completion.TrySetResult("[" + payload + "," + Quote(type) + "," + Now.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture) + "]");
                }
                else e.Events.Add((type, payload));
                return "null";
            default:
                throw new InvalidOperationException($"The simulator does not know the workflow operation '{op}'.");
        }
    }

    private Instance Create(JsonElement a)
    {
        var id = a.TryGetProperty("id", out var idElement) && idElement.ValueKind == JsonValueKind.String ? idElement.GetString()! : "wf-" + (++_nextId).ToString(CultureInfo.InvariantCulture);
        if (_instances.ContainsKey(id)) throw new InvalidOperationException($"CFW:wf:Error: an instance with the id '{id}' already exists");
        var instance = new Instance(id, a.TryGetProperty("params", out var p) ? p.GetRawText() : "null", Now);
        _instances[id] = instance;
        Start(instance);
        return instance;
    }

    private Instance Find(string id) => _instances.TryGetValue(id, out var i) ? i : throw new InvalidOperationException($"CFW:wf:Error: the instance '{id}' does not exist");

    private void Start(Instance instance)
    {
        var generation = ++instance.Generation;
        instance.State = "running";
        var handle = System.Threading.Interlocked.Increment(ref s_nextStepHandle);
        lock (s_stepHandles) s_stepHandles[handle] = (this, instance, generation);
        var typeId = Entry.WorkflowTypeId(FullName);
        instance.Run = RunAsync(instance, generation, typeId, handle);
    }

    private async Task RunAsync(Instance instance, int generation, int typeId, int stepHandle)
    {
        try
        {
            var output = await Entry.RunWorkflowAsync(typeId, EnvHandle, instance.Id, instance.Created.ToUnixTimeMilliseconds(), instance.PayloadJson, stepHandle, null).ConfigureAwait(false);
            if (instance.Generation != generation) return; // an eviction or a restart replaced this run
            instance.OutputJson = output;
            instance.State = "complete";
        }
        catch (Exception e)
        {
            if (instance.Generation != generation) return;
            instance.State = "errored";
            instance.ErrorName = e.GetType().Name;
            instance.ErrorMessage = e.Message;
        }
    }

    // ---------------------------------------------------------------- steps

    private async Task<string> StepAsync(Instance instance, int generation, string op, string name, string argsJson, int callbackId)
    {
        if (instance.Generation != generation) await new TaskCompletionSource().Task.ConfigureAwait(false); // an abandoned run waits for ever, as an evicted isolate does
        var record = instance.Steps.FirstOrDefault(s => s.Name == name);
        if (record is null)
        {
            record = new StepState(name, op);
            instance.Steps.Add(record);
        }

        switch (op)
        {
            case "do":
                return await DoAsync(instance, record, argsJson, callbackId).ConfigureAwait(false);
            case "sleep":
            case "sleepUntil":
                if (instance.Memo.ContainsKey(name))
                {
                    record.Replays++;
                    return "null";
                }

                Now = op == "sleep" ? Now + TimeSpan.FromMilliseconds(double.Parse(argsJson, CultureInfo.InvariantCulture)) : DateTimeOffset.FromUnixTimeMilliseconds(long.Parse(argsJson, CultureInfo.InvariantCulture));
                instance.Memo[name] = "null";
                record.Result = "null";
                return "null";
            case "waitForEvent":
                return await WaitAsync(instance, record, argsJson).ConfigureAwait(false);
            default:
                throw new InvalidOperationException($"The simulator does not know the step operation '{op}'.");
        }
    }

    private async Task<string> WaitAsync(Instance instance, StepState record, string argsJson)
    {
        if (instance.Memo.TryGetValue(record.Name, out var stored))
        {
            record.Replays++;
            return stored;
        }

        using var document = JsonDocument.Parse(argsJson);
        var type = document.RootElement.GetProperty("type").GetString()!;
        TimeSpan? timeout = document.RootElement.TryGetProperty("timeout", out var t) ? TimeSpan.FromMilliseconds(t.GetDouble()) : null;
        var queued = instance.Events.FindIndex(e => e.Type == type);
        string answer;
        if (queued >= 0)
        {
            var (_, payload) = instance.Events[queued];
            instance.Events.RemoveAt(queued);
            answer = "[" + payload + "," + Quote(type) + "," + Now.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture) + "]";
        }
        else
        {
            var waiter = new Waiter(type, new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously));
            instance.Waiter = waiter;
            if (timeout is { } limit && limit < TimeSpan.FromDays(1))
            {
                var winner = await Task.WhenAny(waiter.Completion.Task, Task.Delay(limit)).ConfigureAwait(false);
                if (winner != waiter.Completion.Task)
                {
                    instance.Waiter = null;
                    throw new InvalidOperationException("CFW:wf:WorkflowTimeoutError: The event did not arrive within " + limit + ".");
                }
            }

            answer = await waiter.Completion.Task.ConfigureAwait(false);
        }

        instance.Memo[record.Name] = answer;
        record.Result = answer;
        return answer;
    }

    private async Task<string> DoAsync(Instance instance, StepState record, string configJson, int callbackId)
    {
        if (instance.Memo.TryGetValue(record.Name, out var stored))
        {
            record.Replays++;
            return stored;
        }

        if (_mockedResults.TryGetValue(record.Name, out var mocked))
        {
            instance.Memo[record.Name] = mocked;
            record.Result = mocked;
            return mocked;
        }

        using var document = JsonDocument.Parse(configJson);
        var limit = 5;
        var delay = TimeSpan.FromSeconds(10);
        var backoff = "exponential";
        TimeSpan? timeout = TimeSpan.FromMinutes(10);
        if (document.RootElement.TryGetProperty("retries", out var retries))
        {
            limit = retries.GetProperty("limit").GetInt32();
            delay = TimeSpan.FromMilliseconds(retries.GetProperty("delay").GetDouble());
            backoff = retries.GetProperty("backoff").GetString()!;
        }

        if (document.RootElement.TryGetProperty("timeout", out var timeoutElement)) timeout = TimeSpan.FromMilliseconds(timeoutElement.GetDouble());
        var delays = new List<TimeSpan>();
        for (var attempt = 1; ; attempt++)
        {
            record.Attempts = attempt;
            string frame;
            if (_failures.TryGetValue(record.Name, out var failure) && failure.Times >= attempt) frame = "err\nInvalidOperationException\n" + failure.Message;
            else
            {
                var body = WorkflowStep.RunCallbackAsync(callbackId);
                if (timeout is { } limitTime && await Task.WhenAny(body, Task.Delay(limitTime)).ConfigureAwait(false) != body) frame = "err\nWorkflowTimeoutError\nThe step timed out after " + limitTime + ".";
                else frame = await body.ConfigureAwait(false);
            }

            var newline = frame.IndexOf('\n', StringComparison.Ordinal);
            var kind = frame[..newline];
            var rest = frame[(newline + 1)..];
            if (kind == "ok")
            {
                instance.Memo[record.Name] = rest;
                record.Result = rest;
                return rest;
            }

            var second = rest.IndexOf('\n', StringComparison.Ordinal);
            var name = rest[..second];
            var message = rest[(second + 1)..];
            if (kind == "nonretryable" || attempt > limit) throw new InvalidOperationException("CFW:wf:" + name + ": " + message);
            var wait = backoff switch
            {
                "constant" => delay,
                "linear" => delay * attempt,
                _ => delay * Math.Pow(2, attempt - 1),
            };
            delays.Add(wait);
            record.Delays = delays;
        }
    }

    private static string Quote(string text) => DurableObjects.RpcJson.Quote(text);

    private sealed record Waiter(string Type, TaskCompletionSource<string> Completion);

    private sealed class StepState(string name, string kind)
    {
        internal string Name { get; } = name;

        internal string Kind { get; } = kind;

        internal int Attempts { get; set; }

        internal IReadOnlyList<TimeSpan> Delays { get; set; } = [];

        internal string? Result { get; set; }

        internal int Replays { get; set; }

        internal WorkflowStepRecord ToRecord() => new(Name, Kind, Attempts, Delays, Result, Replays);
    }

    private sealed class Instance(string id, string payloadJson, DateTimeOffset created)
    {
        internal string Id { get; } = id;

        internal string PayloadJson { get; } = payloadJson;

        internal DateTimeOffset Created { get; } = created;

        internal string State { get; set; } = "queued";

        internal bool Paused { get; set; }

        internal string? OutputJson { get; set; }

        internal string? ErrorName { get; set; }

        internal string? ErrorMessage { get; set; }

        internal int Generation { get; set; }

        internal Task? Run { get; set; }

        internal Waiter? Waiter { get; set; }

        internal Dictionary<string, string> Memo { get; } = [];

        internal List<StepState> Steps { get; } = [];

        internal List<(string Type, string Payload)> Events { get; } = [];
    }
}
