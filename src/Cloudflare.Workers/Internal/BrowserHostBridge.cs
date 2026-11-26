using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Versioning;

namespace Cloudflare.Workers.Internal;

/// <summary>The JSImport surface (module <c>cfw</c>, DEC-71). Async operations return a host result id that is pulled with <c>TakeBytes</c>.</summary>
[SupportedOSPlatform("browser")]
internal static partial class HostImports
{
    [JSImport("fetchStart", "cfw")]
    internal static partial Task<int> FetchStart(string url, string method, string headers, byte[]? body, string redirect, int controllerId);

    [JSImport("takeBytes", "cfw")]
    internal static partial byte[] TakeBytes(int id);

    [JSImport("fetchAbort", "cfw")]
    internal static partial void FetchAbort(int controllerId);
}

/// <summary><see cref="IHostBridge"/> over the JavaScript host.</summary>
[SupportedOSPlatform("browser")]
internal sealed class BrowserHostBridge : IHostBridge
{
    public async Task<byte[]> FetchAsync(string url, string method, string headers, byte[]? body, string redirect, int controllerId)
    {
        var id = await HostImports.FetchStart(url, method, headers, body, redirect, controllerId).ConfigureAwait(false);
        return HostImports.TakeBytes(id);
    }

    public void AbortFetch(int controllerId) => HostImports.FetchAbort(controllerId);
}
