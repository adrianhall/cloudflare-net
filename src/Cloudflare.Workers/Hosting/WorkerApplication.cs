using System.ComponentModel;
using Cloudflare.Workers.Internal;
using Cloudflare.Workers.Logging;

namespace Cloudflare.Workers;

/// <summary>
/// The service registrations of <c>Program.cs</c>. The methods are markers: the generator reads the invocation syntax and emits a factory with direct
/// constructor calls (DEC-09), so nothing is recorded or resolved at run time and no reflection, expression trees or container are involved.
/// Conditional or looped registrations cannot be analysed and are rejected with <c>CFW0010</c>.
/// </summary>
public sealed class ServiceRegistrations
{
    internal ServiceRegistrations()
    {
    }

    /// <summary>Registers a singleton (one instance per isolate).</summary>
    /// <typeparam name="TService">The service type, also the implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddSingleton<TService>()
        where TService : class => this;

    /// <summary>Registers a singleton (one instance per isolate).</summary>
    /// <typeparam name="TService">The service type.</typeparam>
    /// <typeparam name="TImplementation">The implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddSingleton<TService, TImplementation>()
        where TService : class
        where TImplementation : class, TService => this;

    /// <summary>Registers a service with one instance per invocation.</summary>
    /// <typeparam name="TService">The service type, also the implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddScoped<TService>()
        where TService : class => this;

    /// <summary>Registers a service with one instance per invocation.</summary>
    /// <typeparam name="TService">The service type.</typeparam>
    /// <typeparam name="TImplementation">The implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddScoped<TService, TImplementation>()
        where TService : class
        where TImplementation : class, TService => this;

    /// <summary>Registers a service created anew for every use.</summary>
    /// <typeparam name="TService">The service type, also the implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddTransient<TService>()
        where TService : class => this;

    /// <summary>Registers a service created anew for every use.</summary>
    /// <typeparam name="TService">The service type.</typeparam>
    /// <typeparam name="TImplementation">The implementation.</typeparam>
    /// <returns>These registrations.</returns>
    public ServiceRegistrations AddTransient<TService, TImplementation>()
        where TService : class
        where TImplementation : class, TService => this;
}

/// <summary>Builds the Worker application (spec §7.1).</summary>
public sealed class WorkerApplicationBuilder
{
    internal WorkerApplicationBuilder()
    {
    }

    /// <summary>Gets the service registrations (markers read by the generator).</summary>
    public ServiceRegistrations Services { get; } = new();

    /// <summary>Gets the logging options.</summary>
    public LoggingOptions Logging { get; } = new();

    /// <summary>
    /// Adds a middleware to every trigger's pipeline, in call order. A marker like the service registrations: the generator reads the call and inlines the chain
    /// (no list of delegates); the call must be unconditional and each middleware type registered once (<c>CFW0010</c>).
    /// </summary>
    /// <typeparam name="T">The middleware; its constructor takes services like a handler class does.</typeparam>
    /// <returns>This builder.</returns>
    public WorkerApplicationBuilder UseMiddleware<T>()
        where T : class, IWorkerMiddleware => this;

    /// <summary>Adds a middleware that only runs when <paramref name="predicate"/> is true for the invocation.</summary>
    /// <typeparam name="T">The middleware.</typeparam>
    /// <param name="predicate">Decides per invocation; it runs when <c>Program.cs</c> runs, so it must not capture per-request state.</param>
    /// <returns>This builder.</returns>
    public WorkerApplicationBuilder UseWhen<T>(Func<WorkerContext, bool> predicate)
        where T : class, IWorkerMiddleware
    {
        ArgumentNullException.ThrowIfNull(predicate);
        MiddlewarePredicate<T>.Predicate = predicate;
        return this;
    }

    /// <summary>Creates the application.</summary>
    /// <returns>The application.</returns>
    public WorkerApplication Build() => new();
}

/// <summary>The predicate of a <c>UseWhen&lt;T&gt;</c> registration. For generated code.</summary>
/// <typeparam name="T">The middleware type.</typeparam>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class MiddlewarePredicate<T>
{
    /// <summary>Gets or sets the predicate; <see langword="null"/> means the middleware always runs.</summary>
    public static Func<WorkerContext, bool>? Predicate { get; set; }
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

/// <summary>Process-wide defaults that generated service code resolves; tests replace them.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class ServiceDefaults
{
    /// <summary>Gets or sets the <see cref="System.TimeProvider"/> handed to services that ask for one.</summary>
    public static TimeProvider TimeProvider { get; set; } = TimeProvider.System;

    private static readonly List<Action> s_resets = [];

    /// <summary>Registers the function that forgets the generated singletons. Called by the generated <c>ServiceFactory</c>; tests use <see cref="ResetSingletons"/>.</summary>
    /// <param name="reset">Clears the singleton fields.</param>
    public static void RegisterSingletonReset(Action reset) => s_resets.Add(reset);

    /// <summary>Forgets every generated singleton, so the next use constructs it again (test isolation: a singleton lives for the isolate).</summary>
    public static void ResetSingletons()
    {
        foreach (var reset in s_resets) reset();
    }
}
