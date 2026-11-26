using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers;

/// <summary>Builds the Worker application. Services and middleware registration arrive in a later phase; today the builder only validates.</summary>
public sealed class WorkerApplicationBuilder
{
    internal WorkerApplicationBuilder()
    {
    }

    /// <summary>Creates the application.</summary>
    /// <returns>The application.</returns>
    public WorkerApplication Build() => new();
}

/// <summary>The Worker application created by <see cref="WorkerApplicationBuilder"/>.</summary>
public sealed class WorkerApplication
{
    internal WorkerApplication()
    {
    }

    /// <summary>Creates a builder.</summary>
    /// <param name="args">Command-line arguments (unused in Workers).</param>
    /// <returns>A new builder.</returns>
    public static WorkerApplicationBuilder CreateBuilder(string[]? args = null) => new();

    /// <summary>Returns immediately. Validates that the generated module initializer registered the dispatcher (DEC-75).</summary>
    /// <exception cref="InvalidOperationException">No <c>[CloudflareWorker]</c> handler was registered.</exception>
    public void Run()
    {
        if (!Entry.IsRegistered)
        {
            throw new InvalidOperationException("No Cloudflare Worker handlers were registered. Declare at least one [CloudflareWorker] method with an [HttpRoute] parameter.");
        }
    }
}
