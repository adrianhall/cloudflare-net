using System.Globalization;
using System.Runtime.InteropServices.JavaScript;

namespace Cloudflare.Workers.TestHooks;

/// <summary>
/// GUARDED TEST CODE (DEC-75): compiled into the Worker assembly only by a build with <c>CloudflareTestHooks=true</c> (the SDK adds this file then), never in a production build and never
/// deployed (CFW2014). The host's test hook <c>/__cfw/memory</c> calls it to report the .NET managed heap next to the wasm linear memory (US-RT-06, PT-HEAP, PT-MEM).
/// </summary>
public static partial class MemoryProbe
{
    /// <summary>The managed heap as JSON: <c>GC.GetTotalMemory(false)</c> and <c>GC.GetGCMemoryInfo()</c> (heap size, fragmented, committed) plus the collection counts.</summary>
    /// <param name="collect">Run a full blocking collection first, so the figures are the live data.</param>
    /// <returns>A JSON object with byte counts.</returns>
    [JSExport]
    public static string Snapshot(bool collect)
    {
        if (collect) GC.Collect();
        var info = GC.GetGCMemoryInfo();
        var c = CultureInfo.InvariantCulture;
        return string.Create(c, $"{{\"totalMemoryBytes\":{GC.GetTotalMemory(false)},\"heapSizeBytes\":{info.HeapSizeBytes},\"fragmentedBytes\":{info.FragmentedBytes},\"totalCommittedBytes\":{info.TotalCommittedBytes},\"memoryLoadBytes\":{info.MemoryLoadBytes},\"gen0\":{GC.CollectionCount(0)},\"gen1\":{GC.CollectionCount(1)},\"gen2\":{GC.CollectionCount(2)},\"collected\":{(collect ? "true" : "false")}}}");
    }
}
