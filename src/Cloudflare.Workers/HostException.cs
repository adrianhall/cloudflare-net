namespace Cloudflare.Workers;

/// <summary>A failure reported by the JavaScript host (spec §6.6). Binding wrappers throw more specific subclasses.</summary>
public class HostException : Exception
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message. It never contains secret values.</param>
    public HostException(string message)
        : base(message)
    {
    }

    /// <summary>Initializes the exception with a cause.</summary>
    /// <param name="message">The message.</param>
    /// <param name="innerException">The cause.</param>
    public HostException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}
