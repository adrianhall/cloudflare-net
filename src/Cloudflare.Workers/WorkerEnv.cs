using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers;

/// <summary>Base class of the user's <c>Env</c> type (DEC-72). It holds the host handle of the platform <c>env</c> object; the generator adds the typed bindings.</summary>
public abstract class WorkerEnv
{
    /// <summary>Initializes a new instance.</summary>
    /// <param name="handle">The host handle of the JavaScript <c>env</c> object.</param>
    protected WorkerEnv(int handle) => Handle = handle;

    /// <summary>Gets the host handle of the JavaScript <c>env</c> object.</summary>
    public int Handle { get; }

    /// <summary>Reads a plain-text variable. For generated code.</summary>
    /// <param name="name">The env binding name.</param>
    /// <param name="defaultValue">The value when the environment has none.</param>
    /// <returns>The value.</returns>
    /// <exception cref="MissingBindingException">There is no value and no default.</exception>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    protected string GetVar(string name, string? defaultValue) =>
        HostBridge.Current.GetEnvString(Handle, name) ?? defaultValue ?? throw new MissingBindingException($"The variable '{name}' is not set and has no default.");

    /// <summary>Reads a secret. For generated code.</summary>
    /// <param name="name">The env binding name.</param>
    /// <returns>The secret.</returns>
    /// <exception cref="MissingSecretException">The environment has no such secret.</exception>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    protected Secret GetSecret(string name) =>
        HostBridge.Current.GetEnvString(Handle, name) is { } value ? new Secret(value) : throw new MissingSecretException(name);
}
