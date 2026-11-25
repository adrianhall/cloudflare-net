using System.Runtime.InteropServices.JavaScript;

// The loader runs Main once (if the host calls runMain); the Worker host calls the JSExports below per request.
#if !S1_NOCONSOLE
Console.WriteLine("HelloWorker: Main ran");
#else
_ = 0; // entry point without System.Console (chunk C: does System.Console still ship?)
#endif

public static partial class Hello
{
    /// <summary>Returns a string computed in C#: runtime version plus a computed value.</summary>
    [JSExport]
    public static string Greet(string name)
    {
        long sum = 0;
        for (int i = 1; i <= 1000; i++) sum += (long)i * i;
        return $"Hello, {name}, from .NET {Environment.Version} ({System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier}); sum of squares 1..1000 = {sum}";
    }
}

/// <summary>Interop round trips for S1 exit criterion 4 (served under /interop/*).</summary>
public static partial class Interop
{
    // ---- JS -> C# (JSExport) ----

    /// <summary>Async export: awaits a .NET timer (Task.Delay) and a JS promise before returning.</summary>
    [JSExport]
    public static async Task<string> GreetAsync(string name, int delayMs)
    {
        await Task.Delay(delayMs);                // .NET timer -> host setTimeout, inside the request
        await HostDelay(1);                       // JS promise awaited in C#
        return $"async hello {name} after {delayMs} ms (managed thread {Environment.CurrentManagedThreadId})";
    }

    /// <summary>Sync export that calls a sync JSImport.</summary>
    [JSExport]
    public static string CallSyncImport(string text) => $"C# got '{HostUpper(text)}' from JS";

    /// <summary>Async export that awaits an async JSImport (a JS Promise from setTimeout).</summary>
    [JSExport]
    public static async Task<string> CallAsyncImport(int ms)
    {
        string v = await HostDelayValue(ms, "payload-from-js");
        return $"C# awaited JS promise ({ms} ms) -> {v}";
    }

    /// <summary>Async export that awaits a host fetch of a public URL.</summary>
    [JSExport]
    public static async Task<string> CallFetch(string url)
    {
        string body = await HostFetchText(url);
        return $"C# received {body.Length} chars; first line: {body.Split('\n')[0]}";
    }

    /// <summary>byte[] in, byte[] out: XOR with a key.</summary>
    [JSExport]
    public static byte[] Xor(byte[] data, int key)
    {
        var o = new byte[data.Length];
        for (int i = 0; i < data.Length; i++) o[i] = (byte)(data[i] ^ key);
        return o;
    }

    /// <summary>C# -> JS with byte[] (copy) and ArraySegment (MemoryView over wasm memory), then returns a summary.</summary>
    [JSExport]
    public static string BytesRoundTrip(byte[] fromJs)
    {
        int jsSum = HostChecksum(fromJs);                    // byte[] marshalled to Uint8Array (copy)
        var buf = new byte[8];
        var seg = new ArraySegment<byte>(buf, 2, 4);         // JS fills these 4 bytes in place
        HostFill(seg, 0x40);
        return $"js checksum of {fromJs.Length} bytes = {jsSum}; segment filled by JS = [{string.Join(",", buf)}]";
    }

    // ---- C# -> JS (JSImport), implemented in host.mjs via setModuleImports("cfw", ...) ----

    [JSImport("hostUpper", "cfw")]
    internal static partial string HostUpper(string s);

    [JSImport("hostDelay", "cfw")]
    internal static partial Task HostDelay(int ms);

    [JSImport("hostDelayValue", "cfw")]
    internal static partial Task<string> HostDelayValue(int ms, string value);

    [JSImport("hostFetchText", "cfw")]
    internal static partial Task<string> HostFetchText(string url);

    [JSImport("hostChecksum", "cfw")]
    internal static partial int HostChecksum(byte[] data);

    [JSImport("hostFill", "cfw")]
    internal static partial void HostFill([JSMarshalAs<JSType.MemoryView>] ArraySegment<byte> segment, int start);
}

/// <summary>Handle-release churn for the 100 k request leak test (chunk C, exit criterion 8 / TR-2).</summary>
public static partial class Leak
{
    // JS object proxies (JSObject, owns a JS-side GC handle) and managed callbacks (JS function proxies that
    // hold a GC handle to the delegate) are created per call and dropped, or Disposed in the explicit variant.
    [JSImport("makeObj", "cfw")]
    internal static partial JSObject MakeObj(int i);

    [JSImport("takeCallback", "cfw")]
    internal static partial void TakeCallback([JSMarshalAs<JSType.Function<JSType.Number>>] Action<int> cb, int i);

    static long s_sum;

    [JSExport]
    public static int Churn(int n, bool dispose)
    {
        for (int i = 0; i < n; i++)
        {
            JSObject o = MakeObj(i);
            s_sum += o.GetPropertyAsInt32("v");
            TakeCallback(x => s_sum += x, i);
            if (dispose) o.Dispose();
        }
        return n;
    }

    [JSExport]
    public static void CollectNow()
    {
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
    }

    [JSExport]
    public static string Stats() =>
        $"{{\"managedHeapBytes\":{GC.GetTotalMemory(false)},\"gcCount0\":{GC.CollectionCount(0)},\"gcCount1\":{GC.CollectionCount(1)},\"gcCount2\":{GC.CollectionCount(2)},\"sum\":{s_sum}}}";
}
