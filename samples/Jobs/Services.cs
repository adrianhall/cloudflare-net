namespace Jobs;

/// <summary>The time source of the cron handler and the middleware; a singleton over <see cref="TimeProvider"/> so tests can fix it.</summary>
public interface IClock
{
    /// <summary>Gets the current time.</summary>
    DateTimeOffset UtcNow { get; }
}

/// <summary>The clock of a deployed Worker.</summary>
public sealed class SystemClock(TimeProvider time) : IClock
{
    /// <inheritdoc/>
    public DateTimeOffset UtcNow => time.GetUtcNow();
}

/// <summary>Adds <c>x-handled-by</c> to every HTTP response (runs for every trigger kind; only HTTP has a response).</summary>
public sealed class HeaderMiddleware : IWorkerMiddleware
{
    /// <inheritdoc/>
    public async ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next)
    {
        await next(context);
        context.Response?.Headers.Set("x-handled-by", "jobs");
    }
}

/// <summary>Logs the KV routes it is applied to with <c>UseWhen</c>.</summary>
public sealed class AuditMiddleware(ILogger<AuditMiddleware> logger) : IWorkerMiddleware
{
    /// <inheritdoc/>
    public async ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next)
    {
        logger.LogInformation("Audit {Method} {Path}", context.Request!.Method, context.Request.Path);
        await next(context);
        context.Response?.Headers.Set("x-audited", "1");
    }
}
