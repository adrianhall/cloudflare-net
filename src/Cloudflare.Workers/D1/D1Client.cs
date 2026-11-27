using Cloudflare.Workers.DurableObjects;
using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Cloudflare.Workers.D1;

/// <summary>The decoded response of one D1 host operation.</summary>
internal sealed class D1Response
{
    internal List<D1ResultData> Results { get; } = [];

    internal D1ExecResult? Exec { get; set; }
}

/// <summary>
/// The D1 transport (DEC-13, DEC-71): the request is a small JSON document written by hand (no System.Text.Json); the host answers with a result
/// id, and .NET pulls a schema frame and then either the array-row JSON body (small results, read with <see cref="Utf8JsonReader"/>) or typed columns
/// (more than 32 rows or 8 KB) with <c>TakeI32</c>, <c>TakeF64</c> and <c>TakeStr</c>.
/// </summary>
internal static class D1Client
{
    internal const int MaxBoundParameters = 100;

    /// <summary>
    /// Builds the request text by hand: <c>Utf8JsonWriter</c> would load System.Text.Json for a document of a fixed shape, which costs 15 to 30 ms of CPU on the first
    /// use in the interpreter (IMP-58). Strings are escaped by <see cref="RpcJson.Quote"/>.
    /// </summary>
    internal static byte[] WriteRequest(string op, IReadOnlyList<(string Sql, D1Value[] Values)> statements, string? execSql = null)
    {
        var sb = new StringBuilder(256);
        sb.Append("{\"op\":").Append(RpcJson.Quote(op));
        if (op == "exec") sb.Append(",\"sql\":").Append(execSql is null ? "null" : RpcJson.Quote(execSql));
        else
        {
            sb.Append(",\"statements\":[");
            var first = true;
            foreach (var (sql, values) in statements)
            {
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"sql\":").Append(RpcJson.Quote(sql)).Append(",\"params\":[");
                for (var i = 0; i < values.Length; i++)
                {
                    if (i > 0) sb.Append(',');
                    AppendValue(sb, values[i]);
                }

                sb.Append("]}");
            }

            sb.Append(']');
        }

        return Encoding.UTF8.GetBytes(sb.Append('}').ToString());
    }

    private static void AppendValue(StringBuilder sb, D1Value v)
    {
        switch (v.Kind)
        {
            case D1ValueKind.Null: sb.Append("null"); break;
            case D1ValueKind.Integer: sb.Append(v.AsInt64().ToString(CultureInfo.InvariantCulture)); break;
            case D1ValueKind.Real:
                var d = v.AsDouble();
                if (!double.IsFinite(d)) throw new ArgumentException("NaN and infinity cannot be bound as D1 values.");
                sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                break;
            case D1ValueKind.Text: sb.Append(RpcJson.Quote(v.AsString())); break;
            default: sb.Append("{\"$b\":\"").Append(Convert.ToBase64String(v.AsBytes())).Append("\"}"); break;
        }
    }

    internal static async Task<D1Response> ExecuteAsync(int envHandle, string binding, byte[] request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested(); // D1 has no abort: cancellation is honoured only before dispatch
        var bridge = HostBridge.Current;
        int id;
        try
        {
            id = await bridge.D1StartAsync(envHandle, binding, request).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not OperationCanceledException and not D1Exception)
        {
            throw new D1Exception(e.Message, e is HostException ? -1 : -1);
        }

        try
        {
            return Decode(bridge, id);
        }
        finally
        {
            bridge.ReleaseResult(id);
        }
    }

    internal static D1Response Decode(IHostBridge bridge, int id)
    {
        var schema = Encoding.UTF8.GetString(bridge.TakeSchema(id)).Split('\n');
        var head = schema[0].Split('\t');
        var response = new D1Response();
        switch (head[0])
        {
            case "error":
                throw new D1Exception(head.Length > 3 ? head[3] : "D1 error", int.Parse(head[1], CultureInfo.InvariantCulture));
            case "exec":
                response.Exec = new D1ExecResult(int.Parse(head[1], CultureInfo.InvariantCulture), double.Parse(head[2], CultureInfo.InvariantCulture));
                return response;
            case "json":
                ReadJsonBody(bridge.TakeBytes(id), response);
                return response;
            case "columns":
                ReadColumns(bridge, id, schema, int.Parse(head[1], CultureInfo.InvariantCulture), response);
                return response;
            default:
                throw new D1Exception($"Unknown D1 result mode '{head[0]}'.");
        }
    }

    // ---- small results: {"results":[{"columns":[..],"rows":[[..]],"meta":{..}}]} ----

    private static void ReadJsonBody(byte[] body, D1Response response)
    {
        var reader = new Utf8JsonReader(body);
        Expect(ref reader, JsonTokenType.StartObject);
        Expect(ref reader, JsonTokenType.PropertyName);
        Expect(ref reader, JsonTokenType.StartArray);
        while (reader.Read() && reader.TokenType == JsonTokenType.StartObject) response.Results.Add(ReadResultObject(ref reader));
    }

    private static D1ResultData ReadResultObject(ref Utf8JsonReader reader)
    {
        var columns = new List<string>();
        var cells = new List<D1Cell>();
        var rows = 0;
        var meta = EmptyMeta;
        while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
        {
            var name = reader.GetString();
            reader.Read();
            switch (name)
            {
                case "columns":
                    while (reader.Read() && reader.TokenType == JsonTokenType.String) columns.Add(reader.GetString()!);
                    break;
                case "rows":
                    while (reader.Read() && reader.TokenType == JsonTokenType.StartArray)
                    {
                        rows++;
                        while (reader.Read() && reader.TokenType != JsonTokenType.EndArray) cells.Add(ReadCell(ref reader));
                    }

                    break;
                case "meta":
                    meta = ReadMeta(ref reader);
                    break;
                default:
                    reader.Skip();
                    break;
            }
        }

        return new D1ResultData(columns.ToArray(), rows, cells.ToArray(), meta);
    }

    private static D1Cell ReadCell(ref Utf8JsonReader reader) => reader.TokenType switch
    {
        JsonTokenType.Null => D1Cell.Null,
        JsonTokenType.Number => D1Cell.OfNumber(reader.GetDouble()),
        JsonTokenType.String => D1Cell.OfText(reader.GetString()!),
        JsonTokenType.True => D1Cell.OfNumber(1),
        JsonTokenType.False => D1Cell.OfNumber(0),
        JsonTokenType.StartObject => ReadBlob(ref reader),
        _ => throw new D1Exception("Unexpected token in a D1 result."),
    };

    private static D1Cell ReadBlob(ref Utf8JsonReader reader)
    {
        reader.Read(); // "$b"
        reader.Read();
        var bytes = reader.GetBytesFromBase64();
        reader.Read(); // EndObject
        return D1Cell.OfBlob(bytes);
    }

    internal static D1Meta EmptyMeta { get; } = new(0, 0, 0, false, 0, 0, 0, null, false);

    private static D1Meta ReadMeta(ref Utf8JsonReader reader)
    {
        double duration = 0;
        int changes = 0, rowsRead = 0, rowsWritten = 0;
        long lastRowId = 0, sizeAfter = 0;
        bool changedDb = false, primary = false;
        string? region = null;
        while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
        {
            var name = reader.GetString();
            reader.Read();
            switch (name)
            {
                case "duration": duration = Number(ref reader); break;
                case "changes": changes = (int)Number(ref reader); break;
                case "last_row_id": lastRowId = (long)Number(ref reader); break;
                case "changed_db": changedDb = reader.TokenType == JsonTokenType.True; break;
                case "size_after": sizeAfter = (long)Number(ref reader); break;
                case "rows_read": rowsRead = (int)Number(ref reader); break;
                case "rows_written": rowsWritten = (int)Number(ref reader); break;
                case "served_by_region": region = reader.TokenType == JsonTokenType.String ? reader.GetString() : null; break;
                case "served_by_primary": primary = reader.TokenType == JsonTokenType.True; break;
                default: reader.Skip(); break;
            }
        }

        return new D1Meta(duration, changes, lastRowId, changedDb, sizeAfter, rowsRead, rowsWritten, region, primary);
    }

    private static double Number(ref Utf8JsonReader reader) => reader.TokenType == JsonTokenType.Number ? reader.GetDouble() : 0;

    private static void Expect(ref Utf8JsonReader reader, JsonTokenType token)
    {
        if (!reader.Read() || reader.TokenType != token) throw new D1Exception($"Malformed D1 result: expected {token}.");
    }

    // ---- large results: schema frame + typed columns ----

    private static void ReadColumns(IHostBridge bridge, int id, string[] schema, int resultCount, D1Response response)
    {
        var line = 1;
        var columnIndex = 0;
        for (var r = 0; r < resultCount; r++)
        {
            var header = schema[line++].Split('\t'); // R <rows> <columns> <meta json>
            var rows = int.Parse(header[1], CultureInfo.InvariantCulture);
            var columnCount = int.Parse(header[2], CultureInfo.InvariantCulture);
            var meta = ReadMeta(Encoding.UTF8.GetBytes(header[3]));
            var names = new string[columnCount];
            var cells = new D1Cell[rows * columnCount];
            for (var c = 0; c < columnCount; c++)
            {
                var col = schema[line++].Split('\t'); // C <name> <kind>
                names[c] = col[1];
                var kind = col[2];
                switch (kind)
                {
                    case "i":
                        var ints = bridge.TakeI32(id, columnIndex);
                        for (var i = 0; i < rows; i++) cells[(i * columnCount) + c] = D1Cell.OfNumber(ints[i]);
                        break;
                    case "d":
                        var doubles = bridge.TakeF64(id, columnIndex);
                        for (var i = 0; i < rows; i++) cells[(i * columnCount) + c] = D1Cell.OfNumber(doubles[i]);
                        break;
                    case "s":
                        var strings = bridge.TakeStr(id, columnIndex);
                        for (var i = 0; i < rows; i++) cells[(i * columnCount) + c] = strings[i] is { } s ? D1Cell.OfText(s) : D1Cell.Null;
                        break;
                    case "b":
                        var blobs = bridge.TakeStr(id, columnIndex);
                        for (var i = 0; i < rows; i++) cells[(i * columnCount) + c] = blobs[i] is { } b ? D1Cell.OfBlob(Convert.FromBase64String(b)) : D1Cell.Null;
                        break;
                    case "m":
                        var mixed = bridge.TakeStr(id, columnIndex);
                        for (var i = 0; i < rows; i++) cells[(i * columnCount) + c] = ParseMixed(mixed[i]);
                        break;
                    default:
                        throw new D1Exception($"Unknown D1 column kind '{kind}'.");
                }

                columnIndex++;
            }

            response.Results.Add(new D1ResultData(names, rows, cells, meta));
        }
    }

    private static D1Meta ReadMeta(byte[] json)
    {
        var reader = new Utf8JsonReader(json);
        reader.Read(); // StartObject
        return ReadMeta(ref reader);
    }

    private static D1Cell ParseMixed(string? json)
    {
        if (json is null) return D1Cell.Null;
        var reader = new Utf8JsonReader(Encoding.UTF8.GetBytes(json));
        reader.Read();
        return ReadCell(ref reader);
    }
}
