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

    [JSImport("envGetString", "cfw")]
    internal static partial string? EnvGetString(int envHandle, string name);

    [JSImport("log", "cfw")]
    internal static partial void Log(int level, string line);

    [JSImport("d1Start", "cfw")]
    internal static partial Task<int> D1Start(int envHandle, string binding, byte[] request);

    [JSImport("bindingStart", "cfw")]
    internal static partial Task<int> BindingStart(int envHandle, string kind, string binding, byte[] request);

    [JSImport("takeSchema", "cfw")]
    internal static partial byte[] TakeSchema(int id);

    [JSImport("takeI32", "cfw")]
    internal static partial int[] TakeI32(int id, int column);

    [JSImport("takeF64", "cfw")]
    internal static partial double[] TakeF64(int id, int column);

    [JSImport("takeStr", "cfw")]
    internal static partial string[] TakeStr(int id, int column);

    [JSImport("releaseResult", "cfw")]
    internal static partial void ReleaseResult(int id);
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

    public string? GetEnvString(int envHandle, string name) => HostImports.EnvGetString(envHandle, name);

    public void Log(Logging.LogLevel level, string line) => HostImports.Log((int)level, line);

    public Task<int> D1StartAsync(int envHandle, string binding, byte[] request) => HostImports.D1Start(envHandle, binding, request);

    public Task<int> BindingStartAsync(int envHandle, string kind, string binding, byte[] request) => HostImports.BindingStart(envHandle, kind, binding, request);

    public byte[] TakeSchema(int id) => HostImports.TakeSchema(id);

    public byte[] TakeBytes(int id) => HostImports.TakeBytes(id);

    public int[] TakeI32(int id, int column) => HostImports.TakeI32(id, column);

    public double[] TakeF64(int id, int column) => HostImports.TakeF64(id, column);

    public string[] TakeStr(int id, int column) => HostImports.TakeStr(id, column);

    public void ReleaseResult(int id) => HostImports.ReleaseResult(id);
}
