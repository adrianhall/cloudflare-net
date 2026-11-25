#if S9_D
using System.Buffers.Text;
using System.Text;

// Option (d): a minimal, forward-only JSON reader/writer for internal frames. No System.Text.Json: only CoreLib
// (Encoding.UTF8, Utf8Parser/Utf8Formatter). Supports the RFC 8259 value grammar with the documented limits:
// property names must not contain escapes; numbers are parsed with Utf8Parser (no big numbers); no depth limit
// other than the stack; input is assumed to be UTF-8 without BOM.

internal ref struct MiniReader
{
    private readonly ReadOnlySpan<byte> _b;
    private int _p;

    public MiniReader(ReadOnlySpan<byte> b) { _b = b; _p = 0; }

    private void Ws()
    {
        while (_p < _b.Length && _b[_p] is (byte)' ' or (byte)'\t' or (byte)'\n' or (byte)'\r') _p++;
    }

    public bool TryConsume(byte c)
    {
        Ws();
        if (_p < _b.Length && _b[_p] == c) { _p++; return true; }
        return false;
    }

    public void Expect(byte c)
    {
        if (!TryConsume(c)) throw new FormatException($"expected '{(char)c}' at {_p}");
    }

    /// <summary>Reads `"name":` and returns the raw bytes of the name (escapes unsupported).</summary>
    public ReadOnlySpan<byte> Name()
    {
        Expect((byte)'"');
        int start = _p;
        while (_b[_p] != (byte)'"')
        {
            if (_b[_p] == (byte)'\\') throw new FormatException("escape in property name");
            _p++;
        }
        var s = _b.Slice(start, _p - start);
        _p++;
        Expect((byte)':');
        return s;
    }

    public bool TryNull()
    {
        Ws();
        if (_b[_p] == (byte)'n') { _p += 4; return true; }
        return false;
    }

    public bool Bool()
    {
        Ws();
        if (_b[_p] == (byte)'t') { _p += 4; return true; }
        _p += 5;
        return false;
    }

    private ReadOnlySpan<byte> NumberSpan()
    {
        Ws();
        int start = _p;
        while (_p < _b.Length && _b[_p] is (>= (byte)'0' and <= (byte)'9') or (byte)'-' or (byte)'+' or (byte)'.' or (byte)'e' or (byte)'E') _p++;
        return _b.Slice(start, _p - start);
    }

    public int Int()
    {
        if (!Utf8Parser.TryParse(NumberSpan(), out int v, out _)) throw new FormatException("int");
        return v;
    }

    public double Double()
    {
        if (!Utf8Parser.TryParse(NumberSpan(), out double v, out _)) throw new FormatException("double");
        return v;
    }

    public string Str()
    {
        Expect((byte)'"');
        int start = _p;
        while (_b[_p] != (byte)'"' && _b[_p] != (byte)'\\') _p++;
        if (_b[_p] == (byte)'"')
        {
            string fast = Encoding.UTF8.GetString(_b.Slice(start, _p - start));
            _p++;
            return fast;
        }
        // slow path: escapes present
        var sb = new StringBuilder();
        int run = start;
        while (true)
        {
            byte c = _b[_p];
            if (c == (byte)'"') { sb.Append(Encoding.UTF8.GetString(_b.Slice(run, _p - run))); _p++; return sb.ToString(); }
            if (c != (byte)'\\') { _p++; continue; }
            sb.Append(Encoding.UTF8.GetString(_b.Slice(run, _p - run)));
            byte e = _b[_p + 1];
            _p += 2;
            switch (e)
            {
                case (byte)'"': sb.Append('"'); break;
                case (byte)'\\': sb.Append('\\'); break;
                case (byte)'/': sb.Append('/'); break;
                case (byte)'b': sb.Append('\b'); break;
                case (byte)'f': sb.Append('\f'); break;
                case (byte)'n': sb.Append('\n'); break;
                case (byte)'r': sb.Append('\r'); break;
                case (byte)'t': sb.Append('\t'); break;
                case (byte)'u':
                    sb.Append((char)(Hex(_b[_p]) << 12 | Hex(_b[_p + 1]) << 8 | Hex(_b[_p + 2]) << 4 | Hex(_b[_p + 3])));
                    _p += 4;
                    break;
                default: throw new FormatException("bad escape");
            }
            run = _p;
        }
    }

    private static int Hex(byte c) => c <= (byte)'9' ? c - '0' : (c | 0x20) - 'a' + 10;

    /// <summary>Skips one value of any kind.</summary>
    public void Skip()
    {
        Ws();
        byte c = _b[_p];
        if (c == (byte)'"') { Str(); return; }
        if (c == (byte)'{' || c == (byte)'[')
        {
            byte close = c == (byte)'{' ? (byte)'}' : (byte)']';
            _p++;
            if (TryConsume(close)) return;
            do
            {
                if (c == (byte)'{') Name();
                Skip();
            } while (TryConsume((byte)','));
            Expect(close);
            return;
        }
        if (c == (byte)'t') { _p += 4; return; }
        if (c == (byte)'f') { _p += 5; return; }
        if (c == (byte)'n') { _p += 4; return; }
        NumberSpan();
    }
}

internal sealed class MiniWriter
{
    private byte[] _buf = new byte[256];
    private int _len;
    private bool _needComma;

    private void Ensure(int extra)
    {
        if (_len + extra <= _buf.Length) return;
        Array.Resize(ref _buf, Math.Max(_buf.Length * 2, _len + extra));
    }

    private void Raw(byte c) { Ensure(1); _buf[_len++] = c; }

    private void Comma()
    {
        if (_needComma) Raw((byte)',');
        _needComma = true;
    }

    public void BeginObject() { Comma(); Raw((byte)'{'); _needComma = false; }
    public void EndObject() { Raw((byte)'}'); _needComma = true; }
    public void BeginArray() { Comma(); Raw((byte)'['); _needComma = false; }
    public void EndArray() { Raw((byte)']'); _needComma = true; }

    /// <summary>Writes `"name":` (names are ASCII literals: no escaping).</summary>
    public void Name(ReadOnlySpan<byte> nameWithQuotesAndColon)
    {
        Comma();
        Ensure(nameWithQuotesAndColon.Length);
        nameWithQuotesAndColon.CopyTo(_buf.AsSpan(_len));
        _len += nameWithQuotesAndColon.Length;
        _needComma = false;
    }

    public void Null() { Comma(); Ensure(4); "null"u8.CopyTo(_buf.AsSpan(_len)); _len += 4; }
    public void Bool(bool v) { Comma(); ReadOnlySpan<byte> t = v ? "true"u8 : "false"u8; Ensure(5); t.CopyTo(_buf.AsSpan(_len)); _len += t.Length; }

    public void Int(int v)
    {
        Comma();
        Ensure(11);
        Utf8Formatter.TryFormat(v, _buf.AsSpan(_len), out int w);
        _len += w;
    }

    public void Double(double v)
    {
        Comma();
        Ensure(32);
        Utf8Formatter.TryFormat(v, _buf.AsSpan(_len), out int w);
        _len += w;
    }

    public void Str(string? s)
    {
        if (s is null) { Null(); return; }
        Comma();
        Raw((byte)'"');
        int run = 0;
        for (int i = 0; i < s.Length; i++)
        {
            char ch = s[i];
            if (ch >= 0x20 && ch != '"' && ch != '\\') continue;
            Flush(s, run, i - run);
            run = i + 1;
            Ensure(6);
            switch (ch)
            {
                case '"': _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'"'; break;
                case '\\': _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'\\'; break;
                case '\n': _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'n'; break;
                case '\r': _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'r'; break;
                case '\t': _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'t'; break;
                default:
                    _buf[_len++] = (byte)'\\'; _buf[_len++] = (byte)'u'; _buf[_len++] = (byte)'0'; _buf[_len++] = (byte)'0';
                    _buf[_len++] = (byte)"0123456789abcdef"[ch >> 4]; _buf[_len++] = (byte)"0123456789abcdef"[ch & 15];
                    break;
            }
        }
        Flush(s, run, s.Length - run);
        Raw((byte)'"');
    }

    private void Flush(string s, int start, int count)
    {
        if (count == 0) return;
        Ensure(Encoding.UTF8.GetMaxByteCount(count));
        _len += Encoding.UTF8.GetBytes(s.AsSpan(start, count), _buf.AsSpan(_len));
    }

    public byte[] ToArray() => _buf.AsSpan(0, _len).ToArray();
}

internal static class OptD
{
    public static SmallRequest ReadSmall(ReadOnlySpan<byte> json)
    {
        var r = new MiniReader(json);
        var o = new SmallRequest();
        r.Expect((byte)'{');
        if (!r.TryConsume((byte)'}'))
        {
            do
            {
                var n = r.Name();
                if (n.SequenceEqual("id"u8)) o.Id = r.Int();
                else if (n.SequenceEqual("method"u8)) o.Method = r.Str();
                else if (n.SequenceEqual("path"u8)) o.Path = r.Str();
                else if (n.SequenceEqual("user"u8)) o.User = ReadUser(ref r);
                else if (n.SequenceEqual("tags"u8)) o.Tags = ReadStrings(ref r);
                else if (n.SequenceEqual("ratio"u8)) o.Ratio = r.Double();
                else if (n.SequenceEqual("debug"u8)) o.Debug = r.Bool();
                else if (n.SequenceEqual("note"u8)) o.Note = r.TryNull() ? null : r.Str();
                else r.Skip();
            } while (r.TryConsume((byte)','));
            r.Expect((byte)'}');
        }
        return o;
    }

    private static User ReadUser(ref MiniReader r)
    {
        var u = new User();
        r.Expect((byte)'{');
        if (!r.TryConsume((byte)'}'))
        {
            do
            {
                var n = r.Name();
                if (n.SequenceEqual("id"u8)) u.Id = r.Int();
                else if (n.SequenceEqual("name"u8)) u.Name = r.Str();
                else r.Skip();
            } while (r.TryConsume((byte)','));
            r.Expect((byte)'}');
        }
        return u;
    }

    private static string[] ReadStrings(ref MiniReader r)
    {
        var l = new List<string>();
        r.Expect((byte)'[');
        if (!r.TryConsume((byte)']'))
        {
            do l.Add(r.Str()); while (r.TryConsume((byte)','));
            r.Expect((byte)']');
        }
        return l.ToArray();
    }

    private static Row ReadRow(ref MiniReader r)
    {
        var o = new Row();
        r.Expect((byte)'{');
        if (!r.TryConsume((byte)'}'))
        {
            do
            {
                var n = r.Name();
                if (n.SequenceEqual("id"u8)) o.Id = r.Int();
                else if (n.SequenceEqual("name"u8)) o.Name = r.Str();
                else if (n.SequenceEqual("email"u8)) o.Email = r.Str();
                else if (n.SequenceEqual("score"u8)) o.Score = r.Double();
                else if (n.SequenceEqual("active"u8)) o.Active = r.Bool();
                else if (n.SequenceEqual("created_at"u8)) o.CreatedAt = r.Str();
                else if (n.SequenceEqual("note"u8)) o.Note = r.TryNull() ? null : r.Str();
                else if (n.SequenceEqual("qty"u8)) o.Qty = r.Int();
                else r.Skip();
            } while (r.TryConsume((byte)','));
            r.Expect((byte)'}');
        }
        return o;
    }

    private static D1Meta ReadMeta(ref MiniReader r)
    {
        var m = new D1Meta();
        r.Expect((byte)'{');
        if (!r.TryConsume((byte)'}'))
        {
            do
            {
                var n = r.Name();
                if (n.SequenceEqual("duration"u8)) m.Duration = r.Double();
                else if (n.SequenceEqual("rows_read"u8)) m.RowsRead = r.Int();
                else if (n.SequenceEqual("rows_written"u8)) m.RowsWritten = r.Int();
                else if (n.SequenceEqual("served_by"u8)) m.ServedBy = r.Str();
                else r.Skip();
            } while (r.TryConsume((byte)','));
            r.Expect((byte)'}');
        }
        return m;
    }

    public static D1Result ReadD1(ReadOnlySpan<byte> json)
    {
        var r = new MiniReader(json);
        var o = new D1Result();
        r.Expect((byte)'{');
        if (!r.TryConsume((byte)'}'))
        {
            do
            {
                var n = r.Name();
                if (n.SequenceEqual("results"u8))
                {
                    var rows = new List<Row>();
                    r.Expect((byte)'[');
                    if (!r.TryConsume((byte)']'))
                    {
                        do rows.Add(ReadRow(ref r)); while (r.TryConsume((byte)','));
                        r.Expect((byte)']');
                    }
                    o.Results = rows.ToArray();
                }
                else if (n.SequenceEqual("meta"u8)) o.Meta = ReadMeta(ref r);
                else r.Skip();
            } while (r.TryConsume((byte)','));
            r.Expect((byte)'}');
        }
        return o;
    }

    /// <summary>Raw frame {"columns":[..],"rows":[[..]],"meta":{..}}; "columns" must come first.</summary>
    public static D1Result ReadRaw(ReadOnlySpan<byte> json)
    {
        var r = new MiniReader(json);
        var o = new D1Result();
        int[] map = [];
        r.Expect((byte)'{');
        do
        {
            var n = r.Name();
            if (n.SequenceEqual("columns"u8))
            {
                var cols = new List<int>();
                r.Expect((byte)'[');
                if (!r.TryConsume((byte)']'))
                {
                    do cols.Add(RawCol.Index(r.Str())); while (r.TryConsume((byte)','));
                    r.Expect((byte)']');
                }
                map = cols.ToArray();
            }
            else if (n.SequenceEqual("rows"u8))
            {
                var rows = new List<Row>();
                r.Expect((byte)'[');
                if (!r.TryConsume((byte)']'))
                {
                    do
                    {
                        var row = new Row();
                        r.Expect((byte)'[');
                        for (int j = 0; j < map.Length; j++)
                        {
                            if (j > 0) r.Expect((byte)',');
                            switch (map[j])
                            {
                                case 0: row.Id = r.Int(); break;
                                case 1: row.Name = r.Str(); break;
                                case 2: row.Email = r.Str(); break;
                                case 3: row.Score = r.Double(); break;
                                case 4: row.Active = r.Bool(); break;
                                case 5: row.CreatedAt = r.Str(); break;
                                case 6: row.Note = r.TryNull() ? null : r.Str(); break;
                                case 7: row.Qty = r.Int(); break;
                                default: r.Skip(); break;
                            }
                        }
                        r.Expect((byte)']');
                        rows.Add(row);
                    } while (r.TryConsume((byte)','));
                    r.Expect((byte)']');
                }
                o.Results = rows.ToArray();
            }
            else if (n.SequenceEqual("meta"u8)) o.Meta = ReadMeta(ref r);
            else r.Skip();
        } while (r.TryConsume((byte)','));
        r.Expect((byte)'}');
        return o;
    }

    public static byte[] WriteSmall(SmallRequest s)
    {
        var w = new MiniWriter();
        w.BeginObject();
        w.Name("\"id\":"u8); w.Int(s.Id);
        w.Name("\"method\":"u8); w.Str(s.Method);
        w.Name("\"path\":"u8); w.Str(s.Path);
        w.Name("\"user\":"u8); w.BeginObject();
        w.Name("\"id\":"u8); w.Int(s.User.Id);
        w.Name("\"name\":"u8); w.Str(s.User.Name);
        w.EndObject();
        w.Name("\"tags\":"u8); w.BeginArray();
        foreach (string t in s.Tags) w.Str(t);
        w.EndArray();
        w.Name("\"ratio\":"u8); w.Double(s.Ratio);
        w.Name("\"debug\":"u8); w.Bool(s.Debug);
        w.Name("\"note\":"u8); w.Str(s.Note);
        w.EndObject();
        return w.ToArray();
    }

    private static void WriteMeta(MiniWriter w, D1Meta m)
    {
        w.Name("\"meta\":"u8); w.BeginObject();
        w.Name("\"duration\":"u8); w.Double(m.Duration);
        w.Name("\"rows_read\":"u8); w.Int(m.RowsRead);
        w.Name("\"rows_written\":"u8); w.Int(m.RowsWritten);
        w.Name("\"served_by\":"u8); w.Str(m.ServedBy);
        w.EndObject();
    }

    public static byte[] WriteD1(D1Result d)
    {
        var w = new MiniWriter();
        w.BeginObject();
        w.Name("\"results\":"u8); w.BeginArray();
        foreach (Row r in d.Results)
        {
            w.BeginObject();
            w.Name("\"id\":"u8); w.Int(r.Id);
            w.Name("\"name\":"u8); w.Str(r.Name);
            w.Name("\"email\":"u8); w.Str(r.Email);
            w.Name("\"score\":"u8); w.Double(r.Score);
            w.Name("\"active\":"u8); w.Bool(r.Active);
            w.Name("\"created_at\":"u8); w.Str(r.CreatedAt);
            w.Name("\"note\":"u8); w.Str(r.Note);
            w.Name("\"qty\":"u8); w.Int(r.Qty);
            w.EndObject();
        }
        w.EndArray();
        WriteMeta(w, d.Meta);
        w.EndObject();
        return w.ToArray();
    }

    public static byte[] WriteRaw(D1Result d)
    {
        var w = new MiniWriter();
        w.BeginObject();
        w.Name("\"columns\":"u8); w.BeginArray();
        foreach (string c in RawCol.Names) w.Str(c);
        w.EndArray();
        w.Name("\"rows\":"u8); w.BeginArray();
        foreach (Row r in d.Results)
        {
            w.BeginArray();
            w.Int(r.Id); w.Str(r.Name); w.Str(r.Email); w.Double(r.Score); w.Bool(r.Active); w.Str(r.CreatedAt); w.Str(r.Note); w.Int(r.Qty);
            w.EndArray();
        }
        w.EndArray();
        WriteMeta(w, d.Meta);
        w.EndObject();
        return w.ToArray();
    }
}
#endif
