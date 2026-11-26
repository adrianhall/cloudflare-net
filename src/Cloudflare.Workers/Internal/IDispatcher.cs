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
}
