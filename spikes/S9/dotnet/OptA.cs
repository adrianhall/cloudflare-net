#if S9_A
using System.Text.Json;
using System.Text.Json.Serialization;

// Option (a): System.Text.Json source generation (DEC-11 as written). No reflection serializer is rooted
// (JsonSerializerIsReflectionEnabledByDefault=false); every call passes a JsonTypeInfo from the context.

/// <summary>The array-form frame deserialised the way STJ source-gen can: cells as JsonElement.</summary>
public sealed class RawFrame
{
    public string[] Columns { get; set; } = [];
    public JsonElement[][] Rows { get; set; } = [];
    public D1Meta Meta { get; set; } = new();
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.SnakeCaseLower)]
[JsonSerializable(typeof(SmallRequest))]
[JsonSerializable(typeof(D1Result))]
[JsonSerializable(typeof(RawFrame))]
public partial class S9JsonContext : JsonSerializerContext { }

internal static class OptA
{
    public static SmallRequest ReadSmall(ReadOnlySpan<byte> json) => JsonSerializer.Deserialize(json, S9JsonContext.Default.SmallRequest)!;

    public static D1Result ReadD1(ReadOnlySpan<byte> json) => JsonSerializer.Deserialize(json, S9JsonContext.Default.D1Result)!;

    public static D1Result ReadRaw(ReadOnlySpan<byte> json)
    {
        RawFrame f = JsonSerializer.Deserialize(json, S9JsonContext.Default.RawFrame)!;
        int[] map = new int[f.Columns.Length];
        for (int j = 0; j < map.Length; j++) map[j] = RawCol.Index(f.Columns[j]);
        var rows = new Row[f.Rows.Length];
        for (int i = 0; i < rows.Length; i++)
        {
            var row = new Row();
            JsonElement[] cells = f.Rows[i];
            for (int j = 0; j < map.Length; j++)
            {
                JsonElement c = cells[j];
                switch (map[j])
                {
                    case 0: row.Id = c.GetInt32(); break;
                    case 1: row.Name = c.GetString()!; break;
                    case 2: row.Email = c.GetString()!; break;
                    case 3: row.Score = c.GetDouble(); break;
                    case 4: row.Active = c.GetBoolean(); break;
                    case 5: row.CreatedAt = c.GetString()!; break;
                    case 6: row.Note = c.ValueKind == JsonValueKind.Null ? null : c.GetString(); break;
                    case 7: row.Qty = c.GetInt32(); break;
                }
            }
            rows[i] = row;
        }
        return new D1Result { Results = rows, Meta = f.Meta };
    }

    public static byte[] WriteSmall(SmallRequest s) => JsonSerializer.SerializeToUtf8Bytes(s, S9JsonContext.Default.SmallRequest);

    public static byte[] WriteD1(D1Result d) => JsonSerializer.SerializeToUtf8Bytes(d, S9JsonContext.Default.D1Result);
}
#endif
