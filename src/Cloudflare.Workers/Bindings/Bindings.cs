namespace Cloudflare.Workers.Bindings;

/// <summary>Marks the partial class that describes the Worker's environment (bindings, variables, secrets). One per project (spec §7.3).</summary>
[AttributeUsage(AttributeTargets.Class, AllowMultiple = false)]
public sealed class WorkerEnvAttribute : Attribute
{
}

/// <summary>Declares a D1 database binding. The property name converted to UPPER_SNAKE_CASE is the env binding name unless <see cref="Name"/> is set (DEC-30).</summary>
/// <param name="resource">The database name.</param>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class D1DatabaseAttribute(string resource) : Attribute
{
    /// <summary>Gets the D1 database name (the resource).</summary>
    public string Resource { get; } = resource;

    /// <summary>Gets or sets the env binding name, overriding the UPPER_SNAKE_CASE of the property name.</summary>
    public string? Name { get; init; }
}

/// <summary>Declares a plain-text variable of the environment. The optional positional argument or <see cref="Name"/> is the env name.</summary>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class VarAttribute : Attribute
{
    /// <summary>Initializes the attribute; the env name is derived from the property name.</summary>
    public VarAttribute()
    {
    }

    /// <summary>Initializes the attribute with an explicit env name.</summary>
    /// <param name="name">The env name.</param>
    public VarAttribute(string name) => Name = name;

    /// <summary>Gets or sets the env name.</summary>
    public string? Name { get; init; }

    /// <summary>Gets or sets the value used when the environment does not provide one. It also becomes the default in the generated config fragment.</summary>
    public string? Default { get; init; }
}

/// <summary>Declares a secret of the environment (only a declaration: the value is never written to configuration).</summary>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class SecretAttribute : Attribute
{
    /// <summary>Initializes the attribute; the env name is derived from the property name.</summary>
    public SecretAttribute()
    {
    }

    /// <summary>Initializes the attribute with an explicit env name.</summary>
    /// <param name="name">The env name.</param>
    public SecretAttribute(string name) => Name = name;

    /// <summary>Gets or sets the env name.</summary>
    public string? Name { get; init; }
}

/// <summary>A secret value. <see cref="ToString"/> is redacted so a secret that reaches a log template or an exception message does not leak.</summary>
public readonly struct Secret
{
    private readonly string? _value;

    /// <summary>Initializes a secret.</summary>
    /// <param name="value">The secret value.</param>
    public Secret(string value) => _value = value;

    /// <summary>Gets a value indicating whether a value is present.</summary>
    public bool HasValue => _value is not null;

    /// <summary>Returns the secret value.</summary>
    /// <returns>The value.</returns>
    /// <exception cref="InvalidOperationException">The struct holds no value.</exception>
    public string Reveal() => _value ?? throw new InvalidOperationException("The secret has no value.");

    /// <summary>Returns a redacted placeholder, never the value.</summary>
    /// <returns><c>[redacted]</c>.</returns>
    public override string ToString() => "[redacted]";
}

/// <summary>A declared binding, variable or secret that the environment does not provide.</summary>
public class MissingBindingException : InvalidOperationException
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message (names the binding, never a value).</param>
    public MissingBindingException(string message)
        : base(message)
    {
    }
}

/// <summary>A declared secret that the environment does not provide. The message names the secret, never a value.</summary>
public sealed class MissingSecretException : MissingBindingException
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="name">The env name of the secret.</param>
    public MissingSecretException(string name)
        : base($"The secret '{name}' is not set. Provide it with `cf workers secrets update` (deployed) or .dev.vars (local).")
    {
        Name = name;
    }

    /// <summary>Gets the env name of the missing secret.</summary>
    public string Name { get; }
}
