using System.ComponentModel;

namespace Cloudflare.Workers.Internal;

/// <summary>Implemented by the generated dispatcher of the user assembly and registered through <see cref="Entry.Register"/> (DEC-75).</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public interface IDispatcher
{
    /// <summary>Finds the handler for a request.</summary>
    /// <param name="method">The HTTP method.</param>
    /// <param name="path">The raw path without the query.</param>
    /// <returns>
    /// <c>(handlerIndex &lt;&lt; 1) | asyncBit</c> for a match, <see cref="Entry.RouteNotFound"/> or
    /// <see cref="Entry.RouteMethodNotAllowed"/> otherwise.
    /// </returns>
    int Route(string method, string path);

    /// <summary>Runs a synchronous handler, or builds the 404/405 response for a negative route.</summary>
    /// <param name="route">A value returned by <see cref="Route"/> that is negative or has the async bit clear.</param>
    /// <param name="context">The invocation context.</param>
    /// <returns>The response.</returns>
    WorkerResponse Invoke(int route, WorkerContext context);

    /// <summary>Runs an asynchronous handler.</summary>
    /// <param name="route">A value returned by <see cref="Route"/> with the async bit set.</param>
    /// <param name="context">The invocation context.</param>
    /// <returns>The response.</returns>
    Task<WorkerResponse> InvokeAsync(int route, WorkerContext context);

    /// <summary>Runs a synchronous cron handler.</summary>
    /// <param name="index">The handler index from the manifest's <c>scheduled</c> entry.</param>
    /// <param name="context">The invocation context.</param>
    /// <param name="cron">The cron event.</param>
    void InvokeScheduled(int index, WorkerContext context, CronContext cron);

    /// <summary>Runs an asynchronous cron handler.</summary>
    /// <param name="index">The handler index from the manifest's <c>scheduled</c> entry.</param>
    /// <param name="context">The invocation context.</param>
    /// <param name="cron">The cron event.</param>
    /// <returns>A task that completes with the handler.</returns>
    Task InvokeScheduledAsync(int index, WorkerContext context, CronContext cron);

    /// <summary>Runs a synchronous queue consumer.</summary>
    /// <param name="index">The handler index from the manifest's <c>queues</c> entry.</param>
    /// <param name="context">The invocation context.</param>
    /// <param name="batchFrame">The host's batch frame.</param>
    /// <returns>The ack/retry instructions.</returns>
    byte[] InvokeQueue(int index, WorkerContext context, byte[] batchFrame);

    /// <summary>Runs an asynchronous queue consumer.</summary>
    /// <param name="index">The handler index from the manifest's <c>queues</c> entry.</param>
    /// <param name="context">The invocation context.</param>
    /// <param name="batchFrame">The host's batch frame.</param>
    /// <returns>The ack/retry instructions.</returns>
    Task<byte[]> InvokeQueueAsync(int index, WorkerContext context, byte[] batchFrame);

    /// <summary>Finds the cron handlers of an expression (the host's tables do the same from the manifest; the test kit uses this).</summary>
    /// <param name="cron">The cron expression.</param>
    /// <returns><c>(index &lt;&lt; 1) | asyncBit</c> per handler.</returns>
    int[] FindScheduled(string cron);

    /// <summary>Finds the consumer of a queue.</summary>
    /// <param name="queue">The queue name.</param>
    /// <returns><c>(index &lt;&lt; 1) | asyncBit</c>, or -1 when no handler consumes the queue.</returns>
    int FindQueue(string queue);
}
