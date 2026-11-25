#if S9_C
using System.Runtime.InteropServices.JavaScript;

// Option (c): JSON is parsed/stringified in JS (V8's JSON.parse/stringify); only typed fields cross the boundary
// (one call per operation: scalars plus columnar arrays), or opaque bytes ("c-bytes", crossing cost only).
public static partial class Bench
{
    [JSImport("jsDeser", "s9")]
    internal static partial void JsDeser(int pay);

    [JSImport("jsSerSmall", "s9")]
    internal static partial int JsSerSmall(int id, string method, string path, int userId, string userName, string[] tags, double ratio, bool debug, string? note);

    [JSImport("jsSerRows", "s9")]
    internal static partial int JsSerRows(int pay, int[] id, string[] name, string[] email, double[] score, int[] active, string[] created, string?[] note, int[] qty, double duration, int rowsRead, int rowsWritten, string servedBy);

    [JSImport("jsBytesIn", "s9")]
    internal static partial byte[] JsBytesIn(int pay);

    [JSImport("jsBytesOut", "s9")]
    internal static partial int JsBytesOut(byte[] data);

    internal static int JsSer(int pay)
    {
        if (pay == (int)Pay.Small)
        {
            var s = (SmallRequest)Data.Obj[0]!;
            return JsSerSmall(s.Id, s.Method, s.Path, s.User.Id, s.User.Name, s.Tags, s.Ratio, s.Debug, s.Note);
        }
        var d = (D1Result)Data.Obj[pay]!;
        Row[] rows = d.Results;
        int n = rows.Length;
        var id = new int[n]; var name = new string[n]; var email = new string[n]; var score = new double[n];
        var active = new int[n]; var created = new string[n]; var note = new string?[n]; var qty = new int[n];
        for (int i = 0; i < n; i++)
        {
            Row r = rows[i];
            id[i] = r.Id; name[i] = r.Name; email[i] = r.Email; score[i] = r.Score;
            active[i] = r.Active ? 1 : 0; created[i] = r.CreatedAt; note[i] = r.Note; qty[i] = r.Qty;
        }
        return JsSerRows(pay, id, name, email, score, active, created, note, qty, d.Meta.Duration, d.Meta.RowsRead, d.Meta.RowsWritten, d.Meta.ServedBy);
    }
}

/// <summary>Receivers called by the host after JSON.parse: typed handoff into the same object model.</summary>
public static partial class Sink
{
    [JSExport]
    public static void Small(int id, string method, string path, int userId, string userName, string[] tags, double ratio, bool debug, string? note)
    {
        Data.SinkSmall = new SmallRequest { Id = id, Method = method, Path = path, User = new User { Id = userId, Name = userName }, Tags = tags, Ratio = ratio, Debug = debug, Note = note };
    }

    [JSExport]
    public static void Rows(int[] id, string[] name, string[] email, double[] score, int[] active, string[] created, string?[] note, int[] qty, double duration, int rowsRead, int rowsWritten, string servedBy)
    {
        var rows = new Row[id.Length];
        for (int i = 0; i < rows.Length; i++)
            rows[i] = new Row { Id = id[i], Name = name[i], Email = email[i], Score = score[i], Active = active[i] != 0, CreatedAt = created[i], Note = note[i], Qty = qty[i] };
        Data.SinkD1 = new D1Result { Results = rows, Meta = new D1Meta { Duration = duration, RowsRead = rowsRead, RowsWritten = rowsWritten, ServedBy = servedBy } };
    }

    /// <summary>Test seam: lets the host seed the typed objects of a payload (used when no C# parser is compiled in).</summary>
    [JSExport]
    public static void Seed(int pay)
    {
        Data.Obj[pay] = pay == (int)Pay.Small ? Data.SinkSmall : Data.SinkD1;
    }
}
#endif
