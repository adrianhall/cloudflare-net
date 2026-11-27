using System.Text;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;
using Xunit;

namespace Cloudflare.Workers.Tests;

/// <summary>A scripted host bridge.</summary>
internal sealed class FakeBridge : IHostBridge
{
    public List<(string Url, string Method, string Headers, byte[]? Body, string Redirect)> Calls { get; } = [];
    public List<int> Aborted { get; } = [];
    public Func<TaskCompletionSource<byte[]>>? Pending { get; set; }
    public byte[] Response { get; set; } = FrameCodec.EncodeResponse(200, new HeadersCollection(), "ok"u8);

    public Task<byte[]> FetchAsync(string url, string method, string headers, byte[]? body, string redirect, int controllerId)
    {
        Calls.Add((url, method, headers, body, redirect));
        return Pending is null ? Task.FromResult(Response) : Pending().Task;
    }

    public void AbortFetch(int controllerId) => Aborted.Add(controllerId);

    public string? GetEnvString(int envHandle, string name) => null;

    public void Log(Cloudflare.Workers.Logging.LogLevel level, string line)
    {
    }

    public Task<int> D1StartAsync(int envHandle, string binding, byte[] request) => throw new NotSupportedException();
    public Task<int> BindingStartAsync(int envHandle, string kind, string binding, byte[] request) => throw new NotSupportedException();
    public string DoStateId(int stateHandle) => throw new NotSupportedException();
    public int DoSqlExec(int stateHandle, byte[] request) => throw new NotSupportedException();
    public string? DoKvGet(int stateHandle, string key) => throw new NotSupportedException();
    public void DoKvPut(int stateHandle, string key, string json) => throw new NotSupportedException();
    public bool DoKvDelete(int stateHandle, string key) => throw new NotSupportedException();
    public string DoKvList(int stateHandle, string? prefix, int limit) => throw new NotSupportedException();
    public void DoTransactionSync(int stateHandle, Action body) => throw new NotSupportedException();
    public Task<double> DoAlarmGetAsync(int stateHandle) => throw new NotSupportedException();
    public Task DoAlarmSetAsync(int stateHandle, double unixMilliseconds) => throw new NotSupportedException();
    public Task DoAlarmDeleteAsync(int stateHandle) => throw new NotSupportedException();
    public Task DoDeleteAllAsync(int stateHandle) => throw new NotSupportedException();
    public string DoIdString(int envHandle, string binding, string name) => throw new NotSupportedException();
    public string DoNewId(int envHandle, string binding, string? jurisdiction) => throw new NotSupportedException();
    public Task<string> DoRpcAsync(int envHandle, string binding, bool isName, string value, string? locationHint, int methodId, string argsJson) => throw new NotSupportedException();
    public Task<int> DoFetchAsync(int envHandle, string binding, bool isName, string value, string? locationHint, byte[] requestFrame) => throw new NotSupportedException();

    public Task<int> ServiceFetchAsync(int envHandle, string binding, byte[] requestFrame) => throw new NotSupportedException();
    public Task<string> WorkflowStepAsync(int stepHandle, string op, string name, string argsJson, int callbackId) => throw new NotSupportedException();
    public Task<string> WorkflowClientAsync(int envHandle, string binding, string op, string argsJson) => throw new NotSupportedException();

    public byte[] TakeSchema(int id) => throw new NotSupportedException();

    public byte[] TakeBytes(int id) => throw new NotSupportedException();

    public int[] TakeI32(int id, int column) => throw new NotSupportedException();

    public double[] TakeF64(int id, int column) => throw new NotSupportedException();

    public string[] TakeStr(int id, int column) => throw new NotSupportedException();

    public void ReleaseResult(int id)
    {
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-FETCH")]
public class FetchTests
{
    [Fact]
    public async Task Fetch_sends_options_and_decodes_the_response_frame()
    {
        var headers = new HeadersCollection();
        headers.Add("Content-Type", "application/json");
        var response = new HeadersCollection();
        response.Add("x-up", "1");
        var bridge = new FakeBridge { Response = FrameCodec.EncodeResponse(201, response, "created"u8) };
        HostBridge.Current = bridge;

        var result = await Fetch.Default.FetchAsync("https://api.test/x", new FetchOptions { Method = "POST", Headers = headers, Body = "{}"u8.ToArray(), Redirect = RedirectMode.Manual });

        var call = Assert.Single(bridge.Calls);
        Assert.Equal(("https://api.test/x", "POST", "Content-Type:application/json\n", "manual"), (call.Url, call.Method, call.Headers, call.Redirect));
        Assert.Equal("{}", Encoding.UTF8.GetString(call.Body!));
        Assert.Equal(201, result.Status);
        Assert.True(result.Ok);
        Assert.Equal("1", result.Headers["x-up"]);
        Assert.Equal("created", await result.ReadAsStringAsync());
    }

    [Fact]
    public async Task A_non_2xx_status_is_not_ok_and_a_get_has_no_body()
    {
        var bridge = new FakeBridge { Response = FrameCodec.EncodeResponse(404, new HeadersCollection(), []) };
        HostBridge.Current = bridge;
        var result = await Fetch.Default.FetchAsync("https://api.test/missing");
        Assert.False(result.Ok);
        Assert.Null(bridge.Calls[0].Body);
        Assert.Equal("GET", bridge.Calls[0].Method);
    }

    [Fact]
    public async Task Cancellation_aborts_the_host_fetch_and_throws()
    {
        var pending = new TaskCompletionSource<byte[]>();
        var bridge = new FakeBridge { Pending = () => pending };
        HostBridge.Current = bridge;
        using var cts = new CancellationTokenSource();

        var task = Fetch.Default.FetchAsync("https://api.test/slow", ct: cts.Token).AsTask();
        cts.Cancel();
        pending.SetException(new InvalidOperationException("host aborted"));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
        Assert.Single(bridge.Aborted);
    }

    [Fact]
    public async Task A_timeout_aborts_the_host_fetch()
    {
        var pending = new TaskCompletionSource<byte[]>();
        var bridge = new FakeBridge { Pending = () => pending };
        HostBridge.Current = bridge;

        var task = Fetch.Default.FetchAsync("https://api.test/slow", new FetchOptions { Timeout = TimeSpan.FromMilliseconds(30) }).AsTask();
        var deadline = Task.Delay(TimeSpan.FromSeconds(10));
        while (bridge.Aborted.Count == 0 && !deadline.IsCompleted) await Task.Delay(10);
        pending.SetException(new InvalidOperationException("host aborted"));

        Assert.Single(bridge.Aborted);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
    }

    [Fact]
    public async Task An_already_cancelled_token_never_reaches_the_host()
    {
        var bridge = new FakeBridge();
        HostBridge.Current = bridge;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Fetch.Default.FetchAsync("https://api.test/", ct: new CancellationToken(true)).AsTask());
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task A_bad_url_argument_is_rejected()
    {
        await Assert.ThrowsAsync<ArgumentException>(() => Fetch.Default.FetchAsync("").AsTask());
    }
}

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;
