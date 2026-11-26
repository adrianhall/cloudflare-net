namespace Cloudflare.Workers;

/// <summary>The rest of the pipeline after a middleware.</summary>
/// <param name="context">The invocation context.</param>
/// <returns>A task that completes when the rest of the pipeline did.</returns>
public delegate ValueTask WorkerDelegate(WorkerContext context);

/// <summary>
/// A step around every trigger of the Worker (HTTP, cron, queue). Call <c>next</c> to continue; for HTTP, the handler's response is in
/// <see cref="WorkerContext.Response"/> afterwards, and a middleware that does not call <c>next</c> sets it itself.
/// </summary>
public interface IWorkerMiddleware
{
    /// <summary>Runs the middleware.</summary>
    /// <param name="context">The invocation context.</param>
    /// <param name="next">The rest of the pipeline.</param>
    /// <returns>A task that completes with the middleware.</returns>
    ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next);
}
