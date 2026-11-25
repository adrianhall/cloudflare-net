using System.Runtime.InteropServices.JavaScript;

// S9 harness. Entry point deliberately avoids System.Console (S1 §4f). The Worker host calls the JSExports per request.
_ = 0;

/// <summary>Per-isolate payload store: the UTF-8 JSON bytes (loaded once from JS) and the typed objects built from them.</summary>
public static class Data
{
    public static readonly byte[]?[] Bytes = new byte[4][];
    public static readonly object?[] Obj = new object?[4];
    public static SmallRequest? SinkSmall;
    public static D1Result? SinkD1;
}

public static partial class Bench
{
    public const int None = 0, A = 1, B = 2, C = 3, D = 4, CBytes = 5;

    /// <summary>Stores the payload bytes; with <paramref name="build"/> also builds the typed objects (the source for serialisation).</summary>
    [JSExport]
    public static void Load(int pay, byte[] bytes, bool build)
    {
        Data.Bytes[pay] = bytes;
        if (!build) return; // keeps any previously built objects (serialise sources)
#if S9_D
        Data.Obj[pay] = Parse(D, pay, bytes);
#elif S9_B
        Data.Obj[pay] = Parse(B, pay, bytes);
#elif S9_A
        Data.Obj[pay] = Parse(A, pay, bytes);
#else
        throw new NotSupportedException("no parser compiled in");
#endif
    }

    [JSExport]
    public static void Unload()
    {
        for (int i = 0; i < 4; i++) { Data.Bytes[i] = null; Data.Obj[i] = null; }
        Data.SinkSmall = null;
        Data.SinkD1 = null;
        CollectNow();
    }

    /// <summary>Deserialise with one strategy into the typed model.</summary>
    internal static object Parse(int opt, int pay, ReadOnlySpan<byte> b)
    {
        switch (opt)
        {
#if S9_A
            case A:
                return (Pay)pay switch { Pay.Small => OptA.ReadSmall(b), Pay.D1 or Pay.Step => OptA.ReadD1(b), _ => OptA.ReadRaw(b) };
#endif
#if S9_B
            case B:
                return (Pay)pay switch { Pay.Small => OptB.ReadSmall(b), Pay.D1 or Pay.Step => OptB.ReadD1(b), _ => OptB.ReadRaw(b) };
#endif
#if S9_D
            case D:
                return (Pay)pay switch { Pay.Small => OptD.ReadSmall(b), Pay.D1 or Pay.Step => OptD.ReadD1(b), _ => OptD.ReadRaw(b) };
#endif
            default:
                throw new NotSupportedException($"option {opt} not compiled in");
        }
    }

    /// <summary>Serialise the loaded typed object with one strategy to UTF-8 JSON.</summary>
    internal static byte[] Write(int opt, int pay)
    {
        object src = Data.Obj[pay] ?? throw new InvalidOperationException("payload objects not loaded");
        switch (opt)
        {
#if S9_A
            case A:
                if (pay == (int)Pay.Raw) throw new NotSupportedException("STJ source-gen has no array-row mapping without a custom converter");
                return src is SmallRequest sa ? OptA.WriteSmall(sa) : OptA.WriteD1((D1Result)src);
#endif
#if S9_B
            case B:
                return (Pay)pay switch { Pay.Small => OptB.WriteSmall((SmallRequest)src), Pay.Raw => OptB.WriteRaw((D1Result)src), _ => OptB.WriteD1((D1Result)src) };
#endif
#if S9_D
            case D:
                return (Pay)pay switch { Pay.Small => OptD.WriteSmall((SmallRequest)src), Pay.Raw => OptD.WriteRaw((D1Result)src), _ => OptD.WriteD1((D1Result)src) };
#endif
            default:
                throw new NotSupportedException($"option {opt} not compiled in");
        }
    }

    internal static double Sum(object o) => o is SmallRequest s ? Check.Sum(s) : Check.Sum((D1Result)o);

    /// <summary>One operation: dir 0 = deserialise (JSON bytes -> typed objects), dir 1 = serialise (typed objects -> JSON).
    /// Returns a checksum so nothing is optimised away.</summary>
    internal static double Once(int opt, int pay, int dir)
    {
        byte[] bytes = Data.Bytes[pay]!;
        switch (opt)
        {
            case None:
                return bytes.Length;
            case A:
            case B:
            case D:
                return dir == 0 ? Sum(Parse(opt, pay, bytes)) : Write(opt, pay).Length;
#if S9_C
            case C:
                if (dir == 0)
                {
                    JsDeser(pay);
                    return Sum(pay == (int)Pay.Small ? Data.SinkSmall! : Data.SinkD1!);
                }
                return JsSer(pay);
            case CBytes:
                return dir == 0 ? JsBytesIn(pay).Length : JsBytesOut(bytes);
#endif
            default:
                throw new NotSupportedException($"option {opt} not compiled in");
        }
    }

    [JSExport]
    public static double Checksum(int opt, int pay) => Sum(Data.Obj[pay]!);

    /// <summary>Serialises once and returns the bytes to JS (correctness check; not used in timing).</summary>
    [JSExport]
    public static byte[] Serialize(int opt, int pay) => opt == C ? [] : Write(opt, pay);

    /// <summary>Deserialises once and returns the checksum (correctness check).</summary>
    [JSExport]
    public static double DeserializeOnce(int opt, int pay) => Once(opt, pay, 0);

    static long Alloc()
    {
        try { return GC.GetAllocatedBytesForCurrentThread(); } catch (Exception) { return -1; }
    }

    /// <summary>Runs <paramref name="n"/> operations and returns a JSON object of managed-side measurements.</summary>
    [JSExport]
    public static string Run(int opt, int pay, int dir, int n, bool sampleHeap)
    {
        long a0 = Alloc();
        long total0 = GC.GetTotalAllocatedBytes(false);
        long h0 = GC.GetTotalMemory(false);
        int g0 = GC.CollectionCount(0), g1 = GC.CollectionCount(1), g2 = GC.CollectionCount(2);
        long peak = h0;
        int sampleMask = n <= 64 ? 0 : 7; // every operation for small n, every 8th otherwise
        double sum = 0;
        for (int i = 0; i < n; i++)
        {
            sum += Once(opt, pay, dir);
            if (sampleHeap && (i & sampleMask) == 0) peak = Math.Max(peak, GC.GetTotalMemory(false));
        }
        long a1 = Alloc();
        long total1 = GC.GetTotalAllocatedBytes(false);
        long h1 = GC.GetTotalMemory(false);
        return $"{{\"n\":{n},\"sum\":{sum.ToString("R", System.Globalization.CultureInfo.InvariantCulture)},\"allocThread\":{(a1 < 0 ? -1 : a1 - a0)},\"allocTotal\":{total1 - total0},\"heapBefore\":{h0},\"heapAfter\":{h1},\"heapPeakSampled\":{Math.Max(peak, h1)},\"gc0\":{GC.CollectionCount(0) - g0},\"gc1\":{GC.CollectionCount(1) - g1},\"gc2\":{GC.CollectionCount(2) - g2}}}";
    }

    [JSExport]
    public static void CollectNow()
    {
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
    }

    /// <summary>Managed heap and GC counters; also probes which GC APIs work on Mono wasm.</summary>
    [JSExport]
    public static string Stats()
    {
        string info;
        try
        {
            GCMemoryInfo m = GC.GetGCMemoryInfo();
            info = $"{{\"ok\":true,\"heapSize\":{m.HeapSizeBytes},\"committed\":{m.TotalCommittedBytes},\"available\":{m.TotalAvailableMemoryBytes},\"fragmented\":{m.FragmentedBytes},\"index\":{m.Index}}}";
        }
        catch (Exception e) { info = $"{{\"ok\":false,\"error\":\"{e.GetType().Name}\"}}"; }
        long a0 = Alloc();
        var junk = new byte[1000];
        long a1 = Alloc();
        GC.KeepAlive(junk);
        return $"{{\"managedHeapBytes\":{GC.GetTotalMemory(false)},\"totalAllocatedBytes\":{GC.GetTotalAllocatedBytes(false)},\"gc0\":{GC.CollectionCount(0)},\"gc1\":{GC.CollectionCount(1)},\"gc2\":{GC.CollectionCount(2)},\"allocThreadWorks\":{(a0 >= 0 && a1 - a0 >= 1000 ? "true" : "false")},\"gcMemoryInfo\":{info}}}";
    }
}
