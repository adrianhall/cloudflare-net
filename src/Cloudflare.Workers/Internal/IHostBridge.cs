using System.ComponentModel;
using Cloudflare.Workers.Logging;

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

    /// <summary>Reads a string value (variable or secret) of the platform <c>env</c> object.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="name">The env binding name.</param>
    /// <returns>The value, or <see langword="null"/> when the environment has none.</returns>
    string? GetEnvString(int envHandle, string name);

    /// <summary>Writes one log line (a JSON object) through the host's <c>console</c>.</summary>
    /// <param name="level">The level, which selects <c>console.log</c>, <c>warn</c> or <c>error</c>.</param>
    /// <param name="line">The JSON line.</param>
    void Log(LogLevel level, string line);

    /// <summary>Starts a D1 operation (DEC-71: the host returns a result id that is pulled with the <c>Take*</c> methods).</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The env binding name of the database.</param>
    /// <param name="request">The request JSON (UTF-8): <c>{"op":"all|batch|exec",...}</c>.</param>
    /// <returns>The host result id.</returns>
    Task<int> D1StartAsync(int envHandle, string binding, byte[] request);

    /// <summary>Starts a KV, R2 or Queues operation. The host answers with a result whose schema is a JSON head and whose bytes are the body (<see cref="TakeSchema"/>, <see cref="TakeBytes"/>).</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="kind">The binding kind: <c>kv</c>, <c>r2</c> or <c>queue</c>.</param>
    /// <param name="binding">The env binding name.</param>
    /// <param name="request">The request: <c>u32 headLength | head JSON | body</c> (little-endian).</param>
    /// <returns>The host result id.</returns>
    Task<int> BindingStartAsync(int envHandle, string kind, string binding, byte[] request);

    /// <summary>Pulls the schema frame of a result: its transport mode, per-result row and column counts, column kinds and meta.</summary>
    /// <param name="id">The result id.</param>
    /// <returns>The UTF-8 schema frame.</returns>
    byte[] TakeSchema(int id);

    /// <summary>Pulls the JSON body of a result in the array-row frame (small results).</summary>
    /// <param name="id">The result id.</param>
    /// <returns>The UTF-8 JSON body.</returns>
    byte[] TakeBytes(int id);

    /// <summary>Pulls an <see cref="int"/> column of a large result.</summary>
    /// <param name="id">The result id.</param>
    /// <param name="column">The column index over all results of the schema.</param>
    /// <returns>The values.</returns>
    int[] TakeI32(int id, int column);

    /// <summary>Pulls a <see cref="double"/> column of a large result.</summary>
    /// <param name="id">The result id.</param>
    /// <param name="column">The column index over all results of the schema.</param>
    /// <returns>The values.</returns>
    double[] TakeF64(int id, int column);

    /// <summary>Pulls a string column of a large result (null entries are SQL NULL).</summary>
    /// <param name="id">The result id.</param>
    /// <param name="column">The column index over all results of the schema.</param>
    /// <returns>The values.</returns>
    string[] TakeStr(int id, int column);

    /// <summary>Releases the host-side store of a result once .NET has pulled everything.</summary>
    /// <param name="id">The result id.</param>
    void ReleaseResult(int id);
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
