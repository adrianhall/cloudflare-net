namespace Cloudflare.Workers;

/// <summary>Base class of the user's <c>Env</c> type (DEC-72). It holds the host handle of the platform <c>env</c> object.</summary>
public abstract class WorkerEnv
{
    /// <summary>Initializes a new instance.</summary>
    /// <param name="handle">The host handle of the JavaScript <c>env</c> object.</param>
    protected WorkerEnv(int handle) => Handle = handle;

    /// <summary>Gets the host handle of the JavaScript <c>env</c> object.</summary>
    public int Handle { get; }
}
