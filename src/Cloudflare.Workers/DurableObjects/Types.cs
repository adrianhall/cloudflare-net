using System.ComponentModel;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>Marks a partial class deriving from <see cref="DurableObject"/> as a Durable Object exported by the Worker.</summary>
[AttributeUsage(AttributeTargets.Class, AllowMultiple = false)]
public sealed class DurableObjectAttribute : Attribute
{
    /// <summary>Gets or sets the previous class name when this class is a rename (the fragment then declares the old name as renamed, DEC-47).</summary>
    public string? RenamedFrom { get; init; }
}

/// <summary>Excludes a public method of a Durable Object from the RPC surface.</summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class NotRpcAttribute : Attribute
{
}

/// <summary>Sets the JavaScript name of an RPC method (default: the C# name as written).</summary>
/// <param name="name">The JavaScript method name.</param>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class RpcNameAttribute(string name) : Attribute
{
    /// <summary>Gets the JavaScript method name.</summary>
    public string Name { get; } = name;
}

/// <summary>Declares the namespace binding of a Durable Object class on an <c>[WorkerEnv]</c> property of type <see cref="DurableObjectNamespace{T}"/>.</summary>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class DurableObjectBindingAttribute : Attribute
{
    /// <summary>Gets or sets the env binding name; it defaults to the property name in UPPER_SNAKE_CASE.</summary>
    public string? Name { get; init; }
}

/// <summary>Information about a delivered alarm.</summary>
/// <param name="RetryCount">How many times the alarm was retried before this delivery.</param>
/// <param name="IsRetry">Whether this delivery is a retry.</param>
public sealed record AlarmInfo(int RetryCount, bool IsRetry);

/// <summary>Options of <see cref="DurableObjectNamespace{T}.NewUniqueId"/>.</summary>
public sealed class DurableObjectOptions
{
    /// <summary>Gets the jurisdiction that restricts where the object lives (<c>eu</c>, <c>fedramp</c>).</summary>
    public string? Jurisdiction { get; init; }
}

/// <summary>Options of <see cref="DurableObjectNamespace{T}.Get"/>.</summary>
public sealed class GetOptions
{
    /// <summary>Gets the location hint for the first activation of the object.</summary>
    public string? LocationHint { get; init; }
}

/// <summary>A call to a Durable Object failed. <see cref="Reason"/> is the host's reason when the host rejected it (<c>lock-timeout</c>, <c>runtime-suspect</c>, <c>lock-reentry</c>, …), otherwise <see langword="null"/>.</summary>
public sealed class DurableObjectException : Exception
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message.</param>
    /// <param name="reason">The host's reason, if any.</param>
    public DurableObjectException(string message, string? reason = null)
        : base(message)
    {
        Reason = reason;
    }

    /// <summary>Gets the host's reason (the <c>X-CFW-Reason</c> value), or <see langword="null"/>.</summary>
    public string? Reason { get; }

    /// <summary>Re-maps the <c>CFW:&lt;reason&gt;: detail</c> message text a DO RPC carries (an RPC cannot carry headers, DEC-75).</summary>
    /// <param name="message">The platform's error message.</param>
    /// <returns>An exception carrying the reason when the message has the prefix.</returns>
    internal static DurableObjectException From(string message)
    {
        const string Prefix = "CFW:";
        var at = message.IndexOf(Prefix, StringComparison.Ordinal);
        if (at >= 0)
        {
            var rest = message[(at + Prefix.Length)..];
            var colon = rest.IndexOf(':', StringComparison.Ordinal);
            if (colon > 0) return new DurableObjectException(message[at..], rest[..colon]);
        }

        return new DurableObjectException(message);
    }
}

/// <summary>The id of a Durable Object: by name, by unique id or from a platform id string.</summary>
public readonly struct DurableObjectId
{
    private readonly int _envHandle;
    private readonly string? _binding;
    private readonly bool _isName;
    private readonly string? _value;

    internal DurableObjectId(int envHandle, string binding, bool isName, string value)
    {
        _envHandle = envHandle;
        _binding = binding;
        _isName = isName;
        _value = value;
    }

    internal bool IsName => _isName;

    internal string Value => _value ?? throw new InvalidOperationException("The Durable Object id is not initialised.");

    internal int EnvHandle => _envHandle;

    internal string Binding => _binding ?? throw new InvalidOperationException("The Durable Object id is not initialised.");

    /// <summary>Gets the name the id was created from, or <see langword="null"/> for an id that was created unique or from a string.</summary>
    public string? Name => _isName ? _value : null;

    /// <summary>Returns the platform's id string (64 hex digits). A name-based id asks the platform to compute it.</summary>
    /// <returns>The id string.</returns>
    public override string ToString() => _isName ? HostBridge.Current.DoIdString(_envHandle, Binding, Value) : Value;
}

/// <summary>Library plumbing the generated code reaches through the host. Not part of the public API.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public interface IObjectDispatcher
{
    /// <summary>Finds a Durable Object class by its full name.</summary>
    /// <param name="fullName">The full class name.</param>
    /// <returns>The type id, or -1.</returns>
    int FindObjectType(string fullName);

    /// <summary>Constructs the object of a type.</summary>
    /// <param name="typeId">The type id.</param>
    /// <param name="state">The platform state.</param>
    /// <param name="env">The environment.</param>
    /// <returns>The object.</returns>
    DurableObject CreateObject(int typeId, DurableObjectState state, WorkerEnv env);

    /// <summary>Tells whether an RPC method is asynchronous (the manifest's <c>async</c> flag).</summary>
    /// <param name="obj">The object.</param>
    /// <param name="methodId">The method id.</param>
    /// <returns>True for a method that returns a task.</returns>
    bool IsRpcAsync(DurableObject obj, int methodId);

    /// <summary>Runs a synchronous RPC method.</summary>
    /// <param name="obj">The object.</param>
    /// <param name="methodId">The method id from the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <returns>The JSON result (<c>null</c> for no value).</returns>
    string InvokeRpc(DurableObject obj, int methodId, string argsJson);

    /// <summary>Runs an asynchronous RPC method.</summary>
    /// <param name="obj">The object.</param>
    /// <param name="methodId">The method id from the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <returns>The JSON result (<c>null</c> for no value).</returns>
    Task<string> InvokeRpcAsync(DurableObject obj, int methodId, string argsJson);
}
