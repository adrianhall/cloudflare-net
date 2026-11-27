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

    /// <summary>Gets the platform's id string of a Durable Object state.</summary>
    /// <param name="stateHandle">The host handle of the <c>DurableObjectState</c>.</param>
    /// <returns>The 64-hex-digit id string.</returns>
    string DoStateId(int stateHandle);

    /// <summary>Runs a SQL statement on the object's SQLite storage (synchronous). The request is the D1 request JSON with <c>op</c> <c>all</c>; the answer is a D1-shaped result id.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="request">The request JSON (UTF-8).</param>
    /// <returns>The host result id.</returns>
    int DoSqlExec(int stateHandle, byte[] request);

    /// <summary>Reads a key of the object's key-value storage.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="key">The key.</param>
    /// <returns>The stored JSON text, or <see langword="null"/>.</returns>
    string? DoKvGet(int stateHandle, string key);

    /// <summary>Writes a key of the object's key-value storage.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="key">The key.</param>
    /// <param name="json">The JSON text.</param>
    void DoKvPut(int stateHandle, string key, string json);

    /// <summary>Deletes a key of the object's key-value storage.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="key">The key.</param>
    /// <returns>True when the key existed.</returns>
    bool DoKvDelete(int stateHandle, string key);

    /// <summary>Lists the object's key-value storage.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="prefix">The key prefix, or <see langword="null"/>.</param>
    /// <param name="limit">The most entries, or -1.</param>
    /// <returns>A JSON array of <c>[key, json]</c> pairs.</returns>
    string DoKvList(int stateHandle, string? prefix, int limit);

    /// <summary>Runs <paramref name="body"/> in the platform's <c>transactionSync</c>: an exception rolls the storage writes back.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="body">The synchronous body.</param>
    void DoTransactionSync(int stateHandle, Action body);

    /// <summary>Gets the alarm time.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <returns>Unix milliseconds, or a negative number when no alarm is set.</returns>
    Task<double> DoAlarmGetAsync(int stateHandle);

    /// <summary>Sets the alarm.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <param name="unixMilliseconds">The time.</param>
    /// <returns>A task that completes when the alarm is stored.</returns>
    Task DoAlarmSetAsync(int stateHandle, double unixMilliseconds);

    /// <summary>Deletes the alarm.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <returns>A task that completes when the alarm is gone.</returns>
    Task DoAlarmDeleteAsync(int stateHandle);

    /// <summary>Deletes all storage of the object.</summary>
    /// <param name="stateHandle">The host handle of the state.</param>
    /// <returns>A task that completes when the data is gone.</returns>
    Task DoDeleteAllAsync(int stateHandle);

    /// <summary>Computes the id string of a name-based id.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The namespace binding name.</param>
    /// <param name="name">The name.</param>
    /// <returns>The 64-hex-digit id string.</returns>
    string DoIdString(int envHandle, string binding, string name);

    /// <summary>Creates a unique id.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The namespace binding name.</param>
    /// <param name="jurisdiction">The jurisdiction, or <see langword="null"/>.</param>
    /// <returns>The id string.</returns>
    string DoNewId(int envHandle, string binding, string? jurisdiction);

    /// <summary>Calls an RPC method of a Durable Object. The host parks the calling logical call while it is outstanding (DEC-73) and tells the callee which call it comes from.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The namespace binding name.</param>
    /// <param name="isName">Whether <paramref name="value"/> is a name or an id string.</param>
    /// <param name="value">The name or id string.</param>
    /// <param name="locationHint">The location hint, or <see langword="null"/>.</param>
    /// <param name="methodId">The method id of the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <returns>The JSON result.</returns>
    Task<string> DoRpcAsync(int envHandle, string binding, bool isName, string value, string? locationHint, int methodId, string argsJson);

    /// <summary>Forwards an HTTP request to a Durable Object.</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The namespace binding name.</param>
    /// <param name="isName">Whether <paramref name="value"/> is a name or an id string.</param>
    /// <param name="value">The name or id string.</param>
    /// <param name="locationHint">The location hint, or <see langword="null"/>.</param>
    /// <param name="requestFrame">The HTTP request frame.</param>
    /// <returns>A host result id whose bytes are the response frame.</returns>
    Task<int> DoFetchAsync(int envHandle, string binding, bool isName, string value, string? locationHint, byte[] requestFrame);

    /// <summary>Sends an HTTP request to a service binding (<c>env.NAME.fetch(request)</c>), under the invocation token like a Durable Object fetch (lending and parking, DEC-73).</summary>
    /// <param name="envHandle">The host handle of the env.</param>
    /// <param name="binding">The env binding name.</param>
    /// <param name="requestFrame">The HTTP request frame.</param>
    /// <returns>A host result id whose bytes are the response frame.</returns>
    Task<int> ServiceFetchAsync(int envHandle, string binding, byte[] requestFrame);

    /// <summary>Runs one platform <c>step.*</c> call of a workflow run and waits for it (the run's lock is released while it is outstanding).</summary>
    /// <param name="stepHandle">The host handle of the platform step object.</param>
    /// <param name="op"><c>do</c>, <c>sleep</c>, <c>sleepUntil</c> or <c>waitForEvent</c>.</param>
    /// <param name="name">The step name.</param>
    /// <param name="argsJson">The operation's arguments as JSON: the step configuration, the milliseconds, or <c>{"type","timeout"}</c>.</param>
    /// <param name="callbackId">For <c>do</c>, the id of the callback the host runs through <c>RunCallbackAsync</c>.</param>
    /// <returns>For <c>do</c> the result JSON; for <c>waitForEvent</c> <c>[payload, type, timestampMs]</c>; otherwise <c>null</c>. A failure carries <c>CFW:wf:&lt;ErrorName&gt;: message</c>.</returns>
    Task<string> WorkflowStepAsync(int stepHandle, string op, string name, string argsJson, int callbackId);

    /// <summary>Runs an operation of a workflow binding (<c>create</c>, <c>createBatch</c>, <c>get</c>, <c>status</c>, <c>pause</c>, <c>resume</c>, <c>terminate</c>, <c>restart</c>, <c>sendEvent</c>).</summary>
    /// <param name="envHandle">The host handle of <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    /// <param name="op">The operation.</param>
    /// <param name="argsJson">The arguments as JSON.</param>
    /// <returns>The answer as JSON: the instance id (a JSON string) for <c>create</c> and <c>get</c>, an array of ids for <c>createBatch</c>, <c>[state, output, errorName, errorMessage]</c> for <c>status</c>.</returns>
    Task<string> WorkflowClientAsync(int envHandle, string binding, string op, string argsJson);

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
