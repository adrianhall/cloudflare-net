using System.ComponentModel;

namespace Cloudflare.Workers;

/// <summary>The operations .NET code asks of the JavaScript host. A fake implementation lets tests run on the desktop CLR.</summary>
public interface IHostBridge
{
    /// <summary>Starts a host <c>fetch</c> and returns the response as an HTTP response frame.</summary>
    /// <param name="url">The absolute URL.</param>
    /// <param name="method">The HTTP method.</param>
    /// <param name="headers">Header lines (<c>name:value</c>, newline separated).</param>
    /// <param name="body">The request body or <see langword="null"/>.</param>
    /// <param name="redirect">The redirect mode: <c>follow</c>, <c>manual</c> or <c>error</c>.</param>
    /// <param name="controllerId">An id the host maps to an <c>AbortController</c>; see <see cref="AbortFetch"/>.</param>
    /// <returns>The response frame (<c>STATUS\ncount\nheaders…</c> plus body).</returns>
    Task<byte[]> FetchAsync(string url, string method, string headers, byte[]? body, string redirect, int controllerId);

    /// <summary>Aborts a pending <see cref="FetchAsync"/>.</summary>
    /// <param name="controllerId">The id passed to <see cref="FetchAsync"/>.</param>
    void AbortFetch(int controllerId);
}

/// <summary>Access to the process-wide host bridge.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class HostBridge
{
    private static IHostBridge? s_current;

    /// <summary>Gets or sets the bridge. In the browser runtime it defaults to the JavaScript implementation; elsewhere it must be set.</summary>
    public static IHostBridge Current
    {
        get => s_current ??= CreateDefault();
        set => s_current = value;
    }

    private static IHostBridge CreateDefault() =>
        OperatingSystem.IsBrowser()
            ? new Internal.BrowserHostBridge()
            : throw new InvalidOperationException("No IHostBridge is set. Outside the browser runtime assign HostBridge.Current (for example a test fake).");
}
