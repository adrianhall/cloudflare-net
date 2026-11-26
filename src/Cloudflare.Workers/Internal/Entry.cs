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
    private static Func<int, WorkerEnv>? s_envFactory;

    internal static bool IsRegistered => s_dispatcher is not null;

    internal static IDispatcher Dispatcher => s_dispatcher ?? throw new InvalidOperationException("No dispatcher is registered: the user assembly's module initializer did not run.");

    /// <summary>Registers the generated dispatcher. Called by the generated <c>[ModuleInitializer]</c> of the user assembly.</summary>
    /// <param name="dispatcher">The dispatcher.</param>
    public static void Register(IDispatcher dispatcher)
    {
        ArgumentNullException.ThrowIfNull(dispatcher);
        s_dispatcher = dispatcher;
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
    /// <returns>A result id; pull the response frame with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> HandleFetchAsync(int route, int envHandle, int contextHandle, byte[] requestFrame)
    {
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
    /// <returns>A task that faults when the handler failed.</returns>
    [JSExport]
    public static Task HandleScheduledAsync(int index, int envHandle, int contextHandle, string cron, double scheduledTimeMs) =>
        TriggerPipeline.ScheduledAsync(s_dispatcher, index, envHandle, contextHandle, cron, scheduledTimeMs);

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
    /// <returns>A result id; pull the instruction lines with <see cref="TakeResult"/>.</returns>
    [JSExport]
    public static async Task<int> HandleQueueAsync(int index, int envHandle, int contextHandle, byte[] batchFrame) =>
        ResultStore.Put(await TriggerPipeline.QueueAsync(s_dispatcher, index, envHandle, contextHandle, batchFrame).ConfigureAwait(false));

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
