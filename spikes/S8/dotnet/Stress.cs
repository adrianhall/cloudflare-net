using System.Buffers;
using System.Globalization;
using System.Runtime;
using System.Runtime.InteropServices.JavaScript;
using System.Text.Json;

/// <summary>
/// S8 allocation scenarios. Every export returns a small JSON string with the allocation volume of the call, the GC
/// counts it caused and the managed heap before and after. Retained data lives in static buckets so that Durable
/// Object instances that share one isolate (and therefore one .NET runtime) can be told apart by bucket name.
/// </summary>
public static partial class Stress
{
    private sealed class Small
    {
        public int A;
        public long B;
        public string S = "";
        public Small? Next;
    }

    private sealed class Row
    {
        public int Id;
        public string Name = "";
        public string Email = "";
        public double Score;
        public bool Active;
        public string Created = "";
        public string Note = "";
        public int Qty;
    }

    private static readonly Dictionary<string, List<object>> s_buckets = new();

    private static List<object> Bucket(string name)
    {
        if (!s_buckets.TryGetValue(name, out List<object>? list))
        {
            list = new List<object>();
            s_buckets[name] = list;
        }
        return list;
    }

    private static string Esc(string s) => s.Replace("\\", "\\\\").Replace("\"", "\\\"");

    /// <summary>Allocation scenario. kind: small | large | touch | step | d1 | text. Never throws: failures are reported in the JSON.</summary>
    [JSExport]
    public static string Alloc(string kind, int n, int size, bool retain, string bucket)
    {
        long a0 = GC.GetAllocatedBytesForCurrentThread();
        long h0 = GC.GetTotalMemory(false);
        int g0 = GC.CollectionCount(0), g1 = GC.CollectionCount(1), g2 = GC.CollectionCount(2);
        string error = "";
        string errorType = "";
        int done = 0;
        long checksum = 0;
        try
        {
            List<object>? keep = retain ? Bucket(bucket) : null;
            for (int i = 0; i < n; i++)
            {
                switch (kind)
                {
                    case "small":
                        checksum += Small1(i, size, keep);
                        break;
                    case "large":
                        checksum += Large1(size, keep);
                        break;
                    case "step":
                        checksum += Step1(size, keep);
                        break;
                    case "d1":
                        checksum += D1(i, keep);
                        break;
                    case "touch":
                        checksum += Touch1(size, keep);
                        break;
                    case "text":
                        checksum += Text1(size, keep);
                        break;
                    default:
                        throw new ArgumentException("unknown kind " + kind);
                }
                done++;
            }
        }
        catch (OutOfMemoryException e)
        {
            errorType = "OutOfMemoryException";
            error = e.Message;
        }
        catch (Exception e)
        {
            errorType = e.GetType().Name;
            error = e.Message;
        }
        long a1 = GC.GetAllocatedBytesForCurrentThread();
        return "{\"kind\":\"" + kind + "\",\"n\":" + n + ",\"done\":" + done + ",\"size\":" + size + ",\"retain\":" + (retain ? "true" : "false") +
            ",\"allocBytes\":" + (a1 - a0) + ",\"heapBefore\":" + h0 + ",\"heapAfter\":" + GC.GetTotalMemory(false) +
            ",\"gc0\":" + (GC.CollectionCount(0) - g0) + ",\"gc1\":" + (GC.CollectionCount(1) - g1) + ",\"gc2\":" + (GC.CollectionCount(2) - g2) +
            ",\"checksum\":" + checksum + ",\"errorType\":\"" + errorType + "\",\"error\":\"" + Esc(error) + "\"}";
    }

    private static long Small1(int i, int size, List<object>? keep)
    {
        // a short linked chain of 40-100 byte objects plus a string each: many small allocations
        Small head = new Small { A = i, B = i * 3L, S = "item-" + i.ToString(CultureInfo.InvariantCulture) };
        Small cur = head;
        for (int j = 1; j < Math.Max(1, size); j++)
        {
            cur.Next = new Small { A = j, B = j * 7L, S = "n" + j.ToString(CultureInfo.InvariantCulture) };
            cur = cur.Next;
        }
        keep?.Add(head);
        return head.A + cur.A;
    }

    private static long Large1(int size, List<object>? keep)
    {
        byte[] b = new byte[size];
        b[0] = 1;
        b[size - 1] = 2;
        keep?.Add(b);
        return b[0] + b[size - 1];
    }

    /// <summary>A large array whose every page is written (so the memory is resident, not just reserved).</summary>
    private static long Touch1(int size, List<object>? keep)
    {
        byte[] b = new byte[size];
        Array.Fill(b, (byte)7);
        keep?.Add(b);
        return b[0] + b[size - 1];
    }

    private static long Text1(int chars, List<object>? keep)
    {
        string s = new string('x', chars);
        keep?.Add(s);
        return s.Length;
    }

    private static Row MakeRow(int i) => new Row
    {
        Id = i,
        Name = "name-" + i.ToString(CultureInfo.InvariantCulture) + "-abcdefghijkl",
        Email = "user" + i.ToString(CultureInfo.InvariantCulture) + "@example.com",
        Score = i * 1.37,
        Active = (i & 1) == 0,
        Created = "2026-11-25T10:" + (i % 60).ToString("00", CultureInfo.InvariantCulture) + ":00.000Z",
        Note = "row " + i.ToString(CultureInfo.InvariantCulture) + " lorem ipsum dolor sit amet consectetur",
        Qty = i % 17,
    };

    private static void WriteRows(Utf8JsonWriter w, List<Row> rows)
    {
        w.WriteStartObject();
        w.WritePropertyName("results");
        w.WriteStartArray();
        foreach (Row r in rows)
        {
            w.WriteStartObject();
            w.WriteNumber("id", r.Id);
            w.WriteString("name", r.Name);
            w.WriteString("email", r.Email);
            w.WriteNumber("score", r.Score);
            w.WriteBoolean("active", r.Active);
            w.WriteString("created_at", r.Created);
            w.WriteString("note", r.Note);
            w.WriteNumber("qty", r.Qty);
            w.WriteEndObject();
        }
        w.WriteEndArray();
        w.WriteEndObject();
    }

    private static List<Row> ReadRows(ReadOnlySpan<byte> json)
    {
        var rows = new List<Row>();
        var rd = new Utf8JsonReader(json);
        Row? cur = null;
        string prop = "";
        while (rd.Read())
        {
            switch (rd.TokenType)
            {
                case JsonTokenType.StartObject when rd.CurrentDepth == 2:
                    cur = new Row();
                    break;
                case JsonTokenType.EndObject when rd.CurrentDepth == 2:
                    rows.Add(cur!);
                    break;
                case JsonTokenType.PropertyName:
                    prop = rd.GetString()!;
                    break;
                case JsonTokenType.String when cur != null:
                    string v = rd.GetString()!;
                    if (prop == "name") cur.Name = v;
                    else if (prop == "email") cur.Email = v;
                    else if (prop == "created_at") cur.Created = v;
                    else if (prop == "note") cur.Note = v;
                    break;
                case JsonTokenType.Number when cur != null:
                    if (prop == "id") cur.Id = rd.GetInt32();
                    else if (prop == "score") cur.Score = rd.GetDouble();
                    else if (prop == "qty") cur.Qty = rd.GetInt32();
                    break;
                case JsonTokenType.True when cur != null:
                    cur.Active = true;
                    break;
            }
        }
        return rows;
    }

    /// <summary>A 100-row D1-like result: build the rows, serialise to UTF-8, parse back.</summary>
    private static long D1(int seed, List<object>? keep)
    {
        var rows = new List<Row>(100);
        for (int i = 0; i < 100; i++) rows.Add(MakeRow(seed * 100 + i));
        var buf = new ArrayBufferWriter<byte>(32 * 1024);
        using (var w = new Utf8JsonWriter(buf)) WriteRows(w, rows);
        List<Row> back = ReadRows(buf.WrittenSpan);
        keep?.Add(back);
        return back.Count + buf.WrittenCount;
    }

    /// <summary>A step-like output of about <paramref name="bytes"/> bytes of JSON: build rows, serialise, parse back (the S9 "step" shape).</summary>
    private static long Step1(int bytes, List<object>? keep)
    {
        var buf = new ArrayBufferWriter<byte>(64 * 1024);
        using (var w = new Utf8JsonWriter(buf))
        {
            var rows = new List<Row>();
            int i = 0;
            while (true)
            {
                rows.Add(MakeRow(i++));
                if ((i % 100) == 0 && i * 200 >= bytes) break;
            }
            WriteRows(w, rows);
        }
        byte[] payload = buf.WrittenSpan.ToArray(); // the wire copy, as the host would hold it
        List<Row> back = ReadRows(payload);
        if (keep != null)
        {
            keep.Add(payload);
            keep.Add(back);
        }
        return back.Count + payload.Length;
    }

    /// <summary>Drops one retained bucket (no collection).</summary>
    [JSExport]
    public static double Release(string bucket)
    {
        int n = s_buckets.TryGetValue(bucket, out List<object>? l) ? l.Count : 0;
        s_buckets.Remove(bucket);
        return n;
    }

    /// <summary>Full blocking collection (after finalizers when finalize is true).</summary>
    [JSExport]
    public static string Collect(bool finalize)
    {
        long h0 = GC.GetTotalMemory(false);
        GC.Collect();
        if (finalize)
        {
            GC.WaitForPendingFinalizers();
            GC.Collect();
        }
        return "{\"heapBefore\":" + h0 + ",\"heapAfter\":" + GC.GetTotalMemory(false) + "}";
    }

    /// <summary>Managed heap, GC counters, GC.GetGCMemoryInfo and the MONO_GC_PARAMS value the runtime process sees.</summary>
    [JSExport]
    public static string Stats()
    {
        string info;
        try
        {
            GCMemoryInfo m = GC.GetGCMemoryInfo();
            info = "{\"ok\":true,\"heapSize\":" + m.HeapSizeBytes + ",\"committed\":" + m.TotalCommittedBytes + ",\"available\":" + m.TotalAvailableMemoryBytes +
                ",\"highLoadThreshold\":" + m.HighMemoryLoadThresholdBytes + ",\"memoryLoad\":" + m.MemoryLoadBytes + ",\"fragmented\":" + m.FragmentedBytes +
                ",\"generation\":" + m.Generation + ",\"index\":" + m.Index + ",\"compacted\":" + (m.Compacted ? "true" : "false") + "}";
        }
        catch (Exception e)
        {
            info = "{\"ok\":false,\"error\":\"" + e.GetType().Name + "\"}";
        }
        string retained = "";
        foreach (KeyValuePair<string, List<object>> kv in s_buckets) retained += (retained.Length > 0 ? "," : "") + "\"" + Esc(kv.Key) + "\":" + kv.Value.Count;
        string env = Environment.GetEnvironmentVariable("MONO_GC_PARAMS") ?? "";
        return "{\"managedHeapBytes\":" + GC.GetTotalMemory(false) + ",\"allocThread\":" + GC.GetAllocatedBytesForCurrentThread() +
            ",\"gc0\":" + GC.CollectionCount(0) + ",\"gc1\":" + GC.CollectionCount(1) + ",\"gc2\":" + GC.CollectionCount(2) +
            ",\"monoGcParamsEnv\":\"" + Esc(env) + "\",\"latencyMode\":\"" + GCSettings.LatencyMode + "\",\"gcMemoryInfo\":" + info +
            ",\"retained\":{" + retained + "}}";
    }
}
