#if S9_B
using System.Buffers;
using System.Text.Json;

// Option (b): Utf8JsonReader / Utf8JsonWriter directly, hand-written mapping, no serializer and no JsonTypeInfo.
internal static class OptB
{
    public static SmallRequest ReadSmall(ReadOnlySpan<byte> json)
    {
        var r = new Utf8JsonReader(json);
        var o = new SmallRequest();
        r.Read(); // {
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("id"u8)) { r.Read(); o.Id = r.GetInt32(); }
            else if (r.ValueTextEquals("method"u8)) { r.Read(); o.Method = r.GetString()!; }
            else if (r.ValueTextEquals("path"u8)) { r.Read(); o.Path = r.GetString()!; }
            else if (r.ValueTextEquals("user"u8)) { r.Read(); o.User = ReadUser(ref r); }
            else if (r.ValueTextEquals("tags"u8)) { r.Read(); o.Tags = ReadStrings(ref r); }
            else if (r.ValueTextEquals("ratio"u8)) { r.Read(); o.Ratio = r.GetDouble(); }
            else if (r.ValueTextEquals("debug"u8)) { r.Read(); o.Debug = r.GetBoolean(); }
            else if (r.ValueTextEquals("note"u8)) { r.Read(); o.Note = r.TokenType == JsonTokenType.Null ? null : r.GetString(); }
            else { r.Read(); r.Skip(); }
        }
        return o;
    }

    private static User ReadUser(ref Utf8JsonReader r)
    {
        var u = new User();
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("id"u8)) { r.Read(); u.Id = r.GetInt32(); }
            else if (r.ValueTextEquals("name"u8)) { r.Read(); u.Name = r.GetString()!; }
            else { r.Read(); r.Skip(); }
        }
        return u;
    }

    private static string[] ReadStrings(ref Utf8JsonReader r)
    {
        var l = new List<string>();
        while (r.Read() && r.TokenType != JsonTokenType.EndArray) l.Add(r.GetString()!);
        return l.ToArray();
    }

    private static Row ReadRow(ref Utf8JsonReader r)
    {
        var o = new Row();
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("id"u8)) { r.Read(); o.Id = r.GetInt32(); }
            else if (r.ValueTextEquals("name"u8)) { r.Read(); o.Name = r.GetString()!; }
            else if (r.ValueTextEquals("email"u8)) { r.Read(); o.Email = r.GetString()!; }
            else if (r.ValueTextEquals("score"u8)) { r.Read(); o.Score = r.GetDouble(); }
            else if (r.ValueTextEquals("active"u8)) { r.Read(); o.Active = r.GetBoolean(); }
            else if (r.ValueTextEquals("created_at"u8)) { r.Read(); o.CreatedAt = r.GetString()!; }
            else if (r.ValueTextEquals("note"u8)) { r.Read(); o.Note = r.TokenType == JsonTokenType.Null ? null : r.GetString(); }
            else if (r.ValueTextEquals("qty"u8)) { r.Read(); o.Qty = r.GetInt32(); }
            else { r.Read(); r.Skip(); }
        }
        return o;
    }

    private static D1Meta ReadMeta(ref Utf8JsonReader r)
    {
        var m = new D1Meta();
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("duration"u8)) { r.Read(); m.Duration = r.GetDouble(); }
            else if (r.ValueTextEquals("rows_read"u8)) { r.Read(); m.RowsRead = r.GetInt32(); }
            else if (r.ValueTextEquals("rows_written"u8)) { r.Read(); m.RowsWritten = r.GetInt32(); }
            else if (r.ValueTextEquals("served_by"u8)) { r.Read(); m.ServedBy = r.GetString()!; }
            else { r.Read(); r.Skip(); }
        }
        return m;
    }

    public static D1Result ReadD1(ReadOnlySpan<byte> json)
    {
        var r = new Utf8JsonReader(json);
        var o = new D1Result();
        r.Read(); // {
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("results"u8))
            {
                r.Read(); // [
                var rows = new List<Row>();
                while (r.Read() && r.TokenType == JsonTokenType.StartObject) rows.Add(ReadRow(ref r));
                o.Results = rows.ToArray();
            }
            else if (r.ValueTextEquals("meta"u8)) { r.Read(); o.Meta = ReadMeta(ref r); }
            else { r.Read(); r.Skip(); }
        }
        return o;
    }

    public static D1Result ReadRaw(ReadOnlySpan<byte> json)
    {
        var r = new Utf8JsonReader(json);
        var o = new D1Result();
        int[] map = [];
        r.Read(); // {
        while (r.Read() && r.TokenType == JsonTokenType.PropertyName)
        {
            if (r.ValueTextEquals("columns"u8))
            {
                r.Read();
                var cols = new List<int>();
                while (r.Read() && r.TokenType != JsonTokenType.EndArray) cols.Add(RawCol.Index(r.GetString()!));
                map = cols.ToArray();
            }
            else if (r.ValueTextEquals("rows"u8))
            {
                r.Read(); // [
                var rows = new List<Row>();
                while (r.Read() && r.TokenType == JsonTokenType.StartArray)
                {
                    var row = new Row();
                    for (int j = 0; j < map.Length; j++)
                    {
                        r.Read();
                        switch (map[j])
                        {
                            case 0: row.Id = r.GetInt32(); break;
                            case 1: row.Name = r.GetString()!; break;
                            case 2: row.Email = r.GetString()!; break;
                            case 3: row.Score = r.GetDouble(); break;
                            case 4: row.Active = r.GetBoolean(); break;
                            case 5: row.CreatedAt = r.GetString()!; break;
                            case 6: row.Note = r.TokenType == JsonTokenType.Null ? null : r.GetString(); break;
                            case 7: row.Qty = r.GetInt32(); break;
                            default: r.Skip(); break;
                        }
                    }
                    r.Read(); // ]
                    rows.Add(row);
                }
                o.Results = rows.ToArray();
            }
            else if (r.ValueTextEquals("meta"u8)) { r.Read(); o.Meta = ReadMeta(ref r); }
            else { r.Read(); r.Skip(); }
        }
        return o;
    }

    public static byte[] WriteSmall(SmallRequest s)
    {
        var buf = new ArrayBufferWriter<byte>(256);
        using (var w = new Utf8JsonWriter(buf))
        {
            w.WriteStartObject();
            w.WriteNumber("id"u8, s.Id);
            w.WriteString("method"u8, s.Method);
            w.WriteString("path"u8, s.Path);
            w.WriteStartObject("user"u8);
            w.WriteNumber("id"u8, s.User.Id);
            w.WriteString("name"u8, s.User.Name);
            w.WriteEndObject();
            w.WriteStartArray("tags"u8);
            foreach (string t in s.Tags) w.WriteStringValue(t);
            w.WriteEndArray();
            w.WriteNumber("ratio"u8, s.Ratio);
            w.WriteBoolean("debug"u8, s.Debug);
            w.WriteString("note"u8, s.Note);
            w.WriteEndObject();
        }
        return buf.WrittenSpan.ToArray();
    }

    private static void WriteMeta(Utf8JsonWriter w, D1Meta m)
    {
        w.WriteStartObject("meta"u8);
        w.WriteNumber("duration"u8, m.Duration);
        w.WriteNumber("rows_read"u8, m.RowsRead);
        w.WriteNumber("rows_written"u8, m.RowsWritten);
        w.WriteString("served_by"u8, m.ServedBy);
        w.WriteEndObject();
    }

    public static byte[] WriteD1(D1Result d)
    {
        var buf = new ArrayBufferWriter<byte>(256);
        using (var w = new Utf8JsonWriter(buf))
        {
            w.WriteStartObject();
            w.WriteStartArray("results"u8);
            foreach (Row r in d.Results)
            {
                w.WriteStartObject();
                w.WriteNumber("id"u8, r.Id);
                w.WriteString("name"u8, r.Name);
                w.WriteString("email"u8, r.Email);
                w.WriteNumber("score"u8, r.Score);
                w.WriteBoolean("active"u8, r.Active);
                w.WriteString("created_at"u8, r.CreatedAt);
                w.WriteString("note"u8, r.Note);
                w.WriteNumber("qty"u8, r.Qty);
                w.WriteEndObject();
            }
            w.WriteEndArray();
            WriteMeta(w, d.Meta);
            w.WriteEndObject();
        }
        return buf.WrittenSpan.ToArray();
    }

    public static byte[] WriteRaw(D1Result d)
    {
        var buf = new ArrayBufferWriter<byte>(256);
        using (var w = new Utf8JsonWriter(buf))
        {
            w.WriteStartObject();
            w.WriteStartArray("columns"u8);
            foreach (string c in RawCol.Names) w.WriteStringValue(c);
            w.WriteEndArray();
            w.WriteStartArray("rows"u8);
            foreach (Row r in d.Results)
            {
                w.WriteStartArray();
                w.WriteNumberValue(r.Id); w.WriteStringValue(r.Name); w.WriteStringValue(r.Email); w.WriteNumberValue(r.Score);
                w.WriteBooleanValue(r.Active); w.WriteStringValue(r.CreatedAt); w.WriteStringValue(r.Note); w.WriteNumberValue(r.Qty);
                w.WriteEndArray();
            }
            w.WriteEndArray();
            WriteMeta(w, d.Meta);
            w.WriteEndObject();
        }
        return buf.WrittenSpan.ToArray();
    }
}
#endif
