using System.ComponentModel;
using System.Net;
using System.Runtime.InteropServices.JavaScript;

namespace Cloudflare.Workers.Internal;

/// <summary>
/// JavaScript-callable entry points (DEC-71, DEC-75). The host reads them with <c>getAssemblyExports("Cloudflare.Workers")</c>.
/// Not part of the public API; <c>[JSExport]</c> methods must be public.
/// </summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static partial class Entry
{
    /// <summary>The <see cref="Route"/> result for a path that no handler matches.</summary>
    public const int RouteNotFound = -404;

    /// <summary>The <see cref="Route"/> result for a path that matches only with another method.</summary>
    public const int RouteMethodNotAllowed = -405;

    private static IDispatcher? s_dispatcher;
    private static DurableObjects.IObjectDispatcher? s_objects;
    private static readonly Dictionary<int, DurableObjects.DurableObject> s_objectTable = [];
    private static int s_nextObject;
    private static Workflows.IWorkflowDispatcher? s_workflows;
    private static Func<int, WorkerEnv>? s_envFactory;

    internal static bool IsRegistered => s_dispatcher is not null || s_objects is not null || s_workflows is not null;

    internal static IDispatcher Dispatcher => s_dispatcher ?? throw new InvalidOperationException("No dispatcher is registered: the user assembly's module initializer did not run.");

    /// <summary>Registers the generated dispatcher. Called by the generated <c>[ModuleInitializer]</c> of the user assembly.</summary>
    /// <param name="dispatcher">The dispatcher.</param>
    public static void Register(IDispatcher dispatcher)
    {
        ArgumentNullException.ThrowIfNull(dispatcher);
        s_dispatcher = dispatcher;
    }

    /// <summary>Registers the generated Durable Object dispatcher. Called by the generated <c>[ModuleInitializer]</c> of a project with <c>[DurableObject]</c> classes.</summary>
    /// <param name="objects">The object dispatcher.</param>
    public static void RegisterObjects(DurableObjects.IObjectDispatcher objects)
    {
        ArgumentNullException.ThrowIfNull(objects);
        s_objects = objects;
    }

    internal static DurableObjects.IObjectDispatcher ObjectDispatcher => s_objects ?? throw new InvalidOperationException("No Durable Object dispatcher is registered: the project has no [DurableObject] class, or its module initializer did not run.");

    /// <summary>Registers the generated workflow dispatcher. Called by the generated <c>[ModuleInitializer]</c> of a project with <c>[Workflow]</c> classes.</summary>
    /// <param name="workflows">The workflow dispatcher.</param>
    public static void RegisterWorkflows(Workflows.IWorkflowDispatcher workflows)
    {
        ArgumentNullException.ThrowIfNull(workflows);
        s_workflows = workflows;
    }

    /// <summary>Finds the type id of a workflow class (for the test kit).</summary>
    /// <param name="fullName">The full name of the class.</param>
    /// <returns>The type id.</returns>
    internal static int WorkflowTypeId(string fullName)
    {
        var dispatcher = s_workflows ?? throw new InvalidOperationException("No workflow dispatcher is registered: the project has no [Workflow] class, or its module initializer did not run.");
        var id = dispatcher.FindWorkflowType(fullName);
        return id >= 0 ? id : throw new InvalidOperationException($"The workflow '{fullName}' is not part of this project.");
    }

    /// <summary>Registers the factory of the user's <c>Env</c> type. Called by the generated <c>[ModuleInitializer]</c> of a <c>[WorkerEnv]</c> class (DEC-72).</summary>
    /// <param name="factory">Creates the env object for a host env handle.</param>
    public static void RegisterEnv(Func<int, WorkerEnv> factory)
    {
        ArgumentNullException.ThrowIfNull(factory);
        s_envFactory = factory;
    }

    internal static WorkerEnv CreateEnv(int handle) => s_envFactory?.Invoke(handle) ?? new HostWorkerEnv(handle);

    /// <summary>Finds the handler of a request so the host can choose the sync or the locked async path.</summary>
    /// <param name="method">The HTTP method.</param>
    /// <param name="path">The raw path without the query string.</param>
    /// <returns>An encoded handler index with an async bit, or a negative 404/405 code.</returns>
    [JSExport]
    public static int Route(string method, string path) => s_dispatcher?.Route(method, path) ?? RouteNotFound;

    /// <summary>Runs a synchronous handler, or answers 404/405, entirely on the synchronous path (no lock).</summary>
    /// <param name="route">The value returned by <see cref="Route"/>.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="requestFrame">The HTTP request frame.</param>
    /// <returns>The HTTP response frame.</returns>
    [JSExport]
    public static byte[] HandleFetch(int route, int envHandle, int contextHandle, byte[] requestFrame) =>
        FetchPipeline.Handle(s_dispatcher, route, envHandle, contextHandle, requestFrame);

    /// <summary>Runs an asynchronous handler. The host calls it under the per-isolate lock.</summary>
    /// <param name="route">The value returned by <see cref="Route"/>.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="requestFrame">The HTTP request frame.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A result id; pull the response frame with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> HandleFetchAsync(int route, int envHandle, int contextHandle, byte[] requestFrame, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        var frame = await FetchPipeline.HandleAsync(s_dispatcher, route, envHandle, contextHandle, requestFrame).ConfigureAwait(false);
        return ResultStore.Put(frame);
    }

    /// <summary>Runs a synchronous cron handler (no lock). A failure is logged and rethrown so the platform's retry policy applies.</summary>
    /// <param name="index">The handler index from the manifest.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="cron">The cron expression that fired.</param>
    /// <param name="scheduledTimeMs">The scheduled time in Unix milliseconds.</param>
    [JSExport]
    public static void HandleScheduled(int index, int envHandle, int contextHandle, string cron, double scheduledTimeMs) =>
        TriggerPipeline.Scheduled(s_dispatcher, index, envHandle, contextHandle, cron, scheduledTimeMs);

    /// <summary>Runs an asynchronous cron handler. The host calls it under the per-isolate lock.</summary>
    /// <param name="index">The handler index from the manifest.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="cron">The cron expression that fired.</param>
    /// <param name="scheduledTimeMs">The scheduled time in Unix milliseconds.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A task that faults when the handler failed.</returns>
    [JSExport]
    public static async Task HandleScheduledAsync(int index, int envHandle, int contextHandle, string cron, double scheduledTimeMs, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        await TriggerPipeline.ScheduledAsync(s_dispatcher, index, envHandle, contextHandle, cron, scheduledTimeMs).ConfigureAwait(false);
    }

    /// <summary>Runs a synchronous queue consumer (no lock).</summary>
    /// <param name="index">The handler index from the manifest.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="batchFrame">The batch frame: UTF-8 JSON.</param>
    /// <returns>The ack/retry instruction lines.</returns>
    [JSExport]
    public static byte[] HandleQueue(int index, int envHandle, int contextHandle, byte[] batchFrame) =>
        TriggerPipeline.Queue(s_dispatcher, index, envHandle, contextHandle, batchFrame);

    /// <summary>Runs an asynchronous queue consumer. The host calls it under the per-isolate lock.</summary>
    /// <param name="index">The handler index from the manifest.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="contextHandle">The host handle of the execution context.</param>
    /// <param name="batchFrame">The batch frame: UTF-8 JSON.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A result id; pull the instruction lines with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> HandleQueueAsync(int index, int envHandle, int contextHandle, byte[] batchFrame, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        return ResultStore.Put(await TriggerPipeline.QueueAsync(s_dispatcher, index, envHandle, contextHandle, batchFrame).ConfigureAwait(false));
    }

    /// <summary>Constructs a Durable Object (synchronous). The host calls it once per activation, after the runtime is ready.</summary>
    /// <param name="typeId">The type id of the manifest's <c>durableObjects</c> order.</param>
    /// <param name="contextHandle">The host handle of the platform <c>DurableObjectState</c>.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <returns>The managed object handle.</returns>
    [JSExport]
    public static int CreateObject(int typeId, int contextHandle, int envHandle)
    {
        var obj = ObjectDispatcher.CreateObject(typeId, new DurableObjects.DurableObjectState(contextHandle), CreateEnv(envHandle));
        lock (s_objectTable) s_objectTable[++s_nextObject] = obj;
        return s_nextObject;
    }

    /// <summary>Runs <c>OnInitAsync</c> once per object (DEC-74). The host calls it under the lock and awaits it before every event.</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A task that faults when the initialisation failed.</returns>
    [JSExport]
    public static async Task InitObjectAsync(int objectHandle, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        await Obj(objectHandle).EnsureInitializedAsync().ConfigureAwait(false);
    }

    /// <summary>Runs a synchronous RPC method (no lock).</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    /// <param name="methodId">The method id of the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <returns>The JSON result.</returns>
    [JSExport]
    public static string InvokeObject(int objectHandle, int methodId, string argsJson)
    {
        try
        {
            return ObjectDispatcher.InvokeRpc(Obj(objectHandle), methodId, argsJson);
        }
        catch (Exception e)
        {
            LogObjectFailure(e, "rpc");
            throw;
        }
    }

    /// <summary>Runs an asynchronous RPC method. The host calls it under the lock.</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    /// <param name="methodId">The method id of the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>The JSON result.</returns>
    [JSExport]
    public static async Task<string> InvokeObjectAsync(int objectHandle, int methodId, string argsJson, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        try
        {
            return await ObjectDispatcher.InvokeRpcAsync(Obj(objectHandle), methodId, argsJson).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            LogObjectFailure(e, "rpc");
            throw;
        }
    }

    /// <summary>Runs the object's <c>FetchAsync</c> for a forwarded request.</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    /// <param name="requestFrame">The HTTP request frame.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A result id; pull the response frame with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> ObjectFetchAsync(int objectHandle, byte[] requestFrame, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        var obj = Obj(objectHandle);
        try
        {
            var request = new FrameWorkerRequest(FrameCodec.DecodeRequest(requestFrame));
            var response = await obj.FetchAsync(request).ConfigureAwait(false);
            return ResultStore.Put(FrameCodec.EncodeResponse((int)response.StatusCode, response.Headers, response.Body));
        }
        catch (Exception e)
        {
            LogObjectFailure(e, "fetch");
            throw;
        }
    }

    /// <summary>Runs the object's <c>AlarmAsync</c>. A failure is logged and rethrown so the platform retries the alarm.</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    /// <param name="retryCount">The retry count of this delivery.</param>
    /// <param name="isRetry">Whether this delivery is a retry.</param>
    /// <param name="invocationToken">The call-lock token of this invocation (<see langword="null"/> when it holds no lock); see <see cref="InvocationToken"/>.</param>
    /// <returns>A task that faults when the alarm handler failed.</returns>
    [JSExport]
    public static async Task ObjectAlarmAsync(int objectHandle, int retryCount, bool isRetry, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        try
        {
            await Obj(objectHandle).AlarmAsync(new DurableObjects.AlarmInfo(retryCount, isRetry)).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            LogObjectFailure(e, "alarm");
            throw;
        }
    }

    internal static bool IsRpcAsync(int objectHandle, int methodId) => ObjectDispatcher.IsRpcAsync(Obj(objectHandle), methodId);

    /// <summary>Runs a workflow (DEC-73: the host holds the run's lock ticket, and releases it while the run waits on a platform <c>step.*</c> call).</summary>
    /// <param name="typeId">The workflow type id of the manifest's <c>workflows</c> order.</param>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="instanceId">The instance id.</param>
    /// <param name="timestampMs">When the instance was created, in Unix milliseconds.</param>
    /// <param name="payloadJson">The payload as JSON.</param>
    /// <param name="stepHandle">The host handle of the platform step object.</param>
    /// <param name="invocationToken">The call-lock token of this invocation; see <see cref="InvocationToken"/>.</param>
    /// <returns>The output as JSON.</returns>
    [JSExport]
    public static async Task<string> RunWorkflowAsync(int typeId, int envHandle, string instanceId, double timestampMs, string payloadJson, int stepHandle, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        var dispatcher = s_workflows ?? throw new InvalidOperationException("No workflow dispatcher is registered: the project has no [Workflow] class, or its module initializer did not run.");
        try
        {
            return await dispatcher.CreateWorkflow(typeId, CreateEnv(envHandle)).RunJsonAsync(instanceId, timestampMs, payloadJson, Workflows.WorkflowStep.Create(stepHandle)).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            new Logging.Logger("Cloudflare.Workers.Workflows", null).Log(Logging.LogLevel.Error, default, e, "Unhandled exception in workflow run {InstanceId}", [instanceId]);
            throw;
        }
    }

    /// <summary>Runs the body of a step the platform asked for. It never throws: the answer is a frame (<c>ok</c>, <c>err</c> or <c>nonretryable</c>) the host turns into the result or the error.</summary>
    /// <param name="callbackId">The id the step registered its body under.</param>
    /// <param name="invocationToken">The call-lock token of this invocation.</param>
    /// <returns>A result id; pull the frame with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> RunCallbackAsync(int callbackId, string? invocationToken)
    {
        InvocationToken.Set(invocationToken);
        var frame = await Workflows.WorkflowStep.RunCallbackAsync(callbackId).ConfigureAwait(false);
        return ResultStore.Put(System.Text.Encoding.UTF8.GetBytes(frame));
    }

    /// <summary>Frees a managed object handle (a host handle is freed with the host's own table).</summary>
    /// <param name="objectHandle">The managed object handle.</param>
    [JSExport]
    public static void ReleaseObject(int objectHandle)
    {
        lock (s_objectTable) s_objectTable.Remove(objectHandle);
    }

    private static DurableObjects.DurableObject Obj(int handle)
    {
        lock (s_objectTable) return s_objectTable.TryGetValue(handle, out var obj) ? obj : throw new InvalidOperationException($"No Durable Object with handle {handle}.");
    }

    private static void LogObjectFailure(Exception exception, string kind)
    {
        try
        {
            new Logging.Logger("Cloudflare.Workers.Host", null).Log(Logging.LogLevel.Error, default, exception, "Unhandled exception in Durable Object {Event}", [kind]);
        }
        catch (InvalidOperationException)
        {
            // No host bridge (a desktop unit test without a TestHost).
        }
    }

    /// <summary>Pulls (and frees) a byte result produced by an asynchronous entry.</summary>
    /// <param name="id">The result id.</param>
    /// <returns>The bytes.</returns>
    [JSExport]
    public static byte[] TakeResult(int id) => ResultStore.Take(id);
}

/// <summary>Frame in, dispatcher, frame out. Separate from <see cref="Entry"/> so it runs on the desktop CLR in tests.</summary>
internal static class FetchPipeline
{
    internal static byte[] Handle(IDispatcher? dispatcher, int route, int envHandle, int contextHandle, byte[] requestFrame)
    {
        WorkerContext? context = null;
        try
        {
            context = CreateContext(requestFrame, envHandle, contextHandle);
            var response = (dispatcher ?? throw NoDispatcher()).Invoke(route, context);
            return Encode(response);
        }
        catch (Exception exception)
        {
            return Failure(exception, context);
        }
        finally
        {
            context?.End();
        }
    }

    internal static async Task<byte[]> HandleAsync(IDispatcher? dispatcher, int route, int envHandle, int contextHandle, byte[] requestFrame)
    {
        WorkerContext? context = null;
        try
        {
            context = CreateContext(requestFrame, envHandle, contextHandle);
            var response = await (dispatcher ?? throw NoDispatcher()).InvokeAsync(route, context).ConfigureAwait(false);
            return Encode(response);
        }
        catch (Exception exception)
        {
            return Failure(exception, context);
        }
        finally
        {
            context?.End();
        }
    }

    private static WorkerContext CreateContext(byte[] requestFrame, int envHandle, int contextHandle)
    {
        var decoded = FrameCodec.DecodeRequest(requestFrame);
        var request = new FrameWorkerRequest(decoded);
        return new WorkerContext(Entry.CreateEnv(envHandle), request, contextHandle);
    }

    private static byte[] Encode(WorkerResponse response) =>
        FrameCodec.EncodeResponse((int)response.StatusCode, response.Headers, response.Body);

    private static byte[] Failure(Exception exception, WorkerContext? context)
    {
        // Details stay out of the response body (spec §6.6); the exception goes to the log (console.error through the host), never System.Console.
        try
        {
            new Logging.Logger("Cloudflare.Workers.Host", context).Log(Logging.LogLevel.Error, default, exception, "Unhandled exception in handler {Handler}", [context?.HandlerName]);
        }
        catch (InvalidOperationException)
        {
            // No host bridge (a desktop unit test without a TestHost): the 500 below is still produced.
        }

        // A body that is not valid JSON for the requested type is the client's mistake (US-HTTP-03): 400, not 500.
        var status = exception is System.Text.Json.JsonException ? HttpStatusCode.BadRequest : HttpStatusCode.InternalServerError;
        var headers = new Http.HeadersCollection();
        headers.Set("content-type", "application/problem+json");
        return FrameCodec.EncodeResponse((int)status, headers, System.Text.Encoding.UTF8.GetBytes(Problem.Body(status)));
    }

    private static InvalidOperationException NoDispatcher() =>
        new("No dispatcher is registered: the user assembly's module initializer did not run.");
}

/// <summary>Cron and queue entries: a context without a request, the dispatcher, failure logging.</summary>
internal static class TriggerPipeline
{
    private static WorkerContext Create(int envHandle, int contextHandle) => new(Entry.CreateEnv(envHandle), null, contextHandle);

    private static IDispatcher Require(IDispatcher? dispatcher) =>
        dispatcher ?? throw new InvalidOperationException("No dispatcher is registered: the user assembly's module initializer did not run.");

    internal static void Scheduled(IDispatcher? dispatcher, int index, int envHandle, int contextHandle, string cron, double scheduledTimeMs)
    {
        var context = Create(envHandle, contextHandle);
        try
        {
            Require(dispatcher).InvokeScheduled(index, context, CronContext.Create(cron, scheduledTimeMs));
        }
        catch (Exception e)
        {
            LogFailure(e, context);
            throw;
        }
        finally
        {
            context.End();
        }
    }

    internal static async Task ScheduledAsync(IDispatcher? dispatcher, int index, int envHandle, int contextHandle, string cron, double scheduledTimeMs)
    {
        var context = Create(envHandle, contextHandle);
        try
        {
            await Require(dispatcher).InvokeScheduledAsync(index, context, CronContext.Create(cron, scheduledTimeMs)).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            LogFailure(e, context);
            throw;
        }
        finally
        {
            context.End();
        }
    }

    internal static byte[] Queue(IDispatcher? dispatcher, int index, int envHandle, int contextHandle, byte[] batchFrame)
    {
        var context = Create(envHandle, contextHandle);
        try
        {
            return Require(dispatcher).InvokeQueue(index, context, batchFrame);
        }
        finally
        {
            context.End();
        }
    }

    internal static async Task<byte[]> QueueAsync(IDispatcher? dispatcher, int index, int envHandle, int contextHandle, byte[] batchFrame)
    {
        var context = Create(envHandle, contextHandle);
        try
        {
            return await Require(dispatcher).InvokeQueueAsync(index, context, batchFrame).ConfigureAwait(false);
        }
        finally
        {
            context.End();
        }
    }

    internal static void LogFailure(Exception exception, WorkerContext context) => context.LogFailure(exception);
}

internal sealed class HostWorkerEnv(int handle) : WorkerEnv(handle);
