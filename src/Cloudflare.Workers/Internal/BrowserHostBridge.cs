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

    [JSImport("doStateId", "cfw")]
    internal static partial string DoStateId(int state);

    [JSImport("doSqlExec", "cfw")]
    internal static partial int DoSqlExec(int state, byte[] request);

    [JSImport("doKvGet", "cfw")]
    internal static partial string? DoKvGet(int state, string key);

    [JSImport("doKvPut", "cfw")]
    internal static partial void DoKvPut(int state, string key, string json);

    [JSImport("doKvDelete", "cfw")]
    internal static partial bool DoKvDelete(int state, string key);

    [JSImport("doKvList", "cfw")]
    internal static partial string DoKvList(int state, string? prefix, int limit);

    [JSImport("doTransactionSync", "cfw")]
    internal static partial void DoTransactionSync(int state, [JSMarshalAs<JSType.Function>] Action body);

    [JSImport("doAlarmGet", "cfw")]
    internal static partial Task<double> DoAlarmGet(int state);

    [JSImport("doAlarmSet", "cfw")]
    internal static partial Task DoAlarmSet(int state, double unixMilliseconds);

    [JSImport("doAlarmDelete", "cfw")]
    internal static partial Task DoAlarmDelete(int state);

    [JSImport("doDeleteAll", "cfw")]
    internal static partial Task DoDeleteAll(int state);

    [JSImport("doIdString", "cfw")]
    internal static partial string DoIdString(int env, string binding, string name);

    [JSImport("doNewId", "cfw")]
    internal static partial string DoNewId(int env, string binding, string? jurisdiction);

    [JSImport("doRpcStart", "cfw")]
    internal static partial Task<string> DoRpcStart(string? invocationToken, int env, string binding, bool isName, string value, string? locationHint, int methodId, string argsJson);

    [JSImport("doFetchStart", "cfw")]
    internal static partial Task<int> DoFetchStart(string? invocationToken, int env, string binding, bool isName, string value, string? locationHint, byte[] frame);

    [JSImport("serviceFetchStart", "cfw")]
    internal static partial Task<int> ServiceFetchStart(string? invocationToken, int env, string binding, byte[] frame);

    [JSImport("wfStep", "cfw")]
    internal static partial Task<string> WfStep(string? invocationToken, int stepHandle, string op, string name, string argsJson, int callbackId);

    [JSImport("wfClient", "cfw")]
    internal static partial Task<string> WfClient(int env, string binding, string op, string argsJson);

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

    public string DoStateId(int stateHandle) => HostImports.DoStateId(stateHandle);

    public int DoSqlExec(int stateHandle, byte[] request) => HostImports.DoSqlExec(stateHandle, request);

    public string? DoKvGet(int stateHandle, string key) => HostImports.DoKvGet(stateHandle, key);

    public void DoKvPut(int stateHandle, string key, string json) => HostImports.DoKvPut(stateHandle, key, json);

    public bool DoKvDelete(int stateHandle, string key) => HostImports.DoKvDelete(stateHandle, key);

    public string DoKvList(int stateHandle, string? prefix, int limit) => HostImports.DoKvList(stateHandle, prefix, limit);

    public void DoTransactionSync(int stateHandle, Action body) => HostImports.DoTransactionSync(stateHandle, body);

    public Task<double> DoAlarmGetAsync(int stateHandle) => HostImports.DoAlarmGet(stateHandle);

    public Task DoAlarmSetAsync(int stateHandle, double unixMilliseconds) => HostImports.DoAlarmSet(stateHandle, unixMilliseconds);

    public Task DoAlarmDeleteAsync(int stateHandle) => HostImports.DoAlarmDelete(stateHandle);

    public Task DoDeleteAllAsync(int stateHandle) => HostImports.DoDeleteAll(stateHandle);

    public string DoIdString(int envHandle, string binding, string name) => HostImports.DoIdString(envHandle, binding, name);

    public string DoNewId(int envHandle, string binding, string? jurisdiction) => HostImports.DoNewId(envHandle, binding, jurisdiction);

    public Task<string> DoRpcAsync(int envHandle, string binding, bool isName, string value, string? locationHint, int methodId, string argsJson) =>
        HostImports.DoRpcStart(InvocationToken.Current, envHandle, binding, isName, value, locationHint, methodId, argsJson);

    public Task<int> DoFetchAsync(int envHandle, string binding, bool isName, string value, string? locationHint, byte[] requestFrame) =>
        HostImports.DoFetchStart(InvocationToken.Current, envHandle, binding, isName, value, locationHint, requestFrame);

    public Task<int> ServiceFetchAsync(int envHandle, string binding, byte[] requestFrame) =>
        HostImports.ServiceFetchStart(InvocationToken.Current, envHandle, binding, requestFrame);

    public Task<string> WorkflowStepAsync(int stepHandle, string op, string name, string argsJson, int callbackId) =>
        HostImports.WfStep(InvocationToken.Current, stepHandle, op, name, argsJson, callbackId);

    public Task<string> WorkflowClientAsync(int envHandle, string binding, string op, string argsJson) => HostImports.WfClient(envHandle, binding, op, argsJson);

    public byte[] TakeSchema(int id) => HostImports.TakeSchema(id);

    public byte[] TakeBytes(int id) => HostImports.TakeBytes(id);

    public int[] TakeI32(int id, int column) => HostImports.TakeI32(id, column);

    public double[] TakeF64(int id, int column) => HostImports.TakeF64(id, column);

    public string[] TakeStr(int id, int column) => HostImports.TakeStr(id, column);

    public void ReleaseResult(int id) => HostImports.ReleaseResult(id);
}
