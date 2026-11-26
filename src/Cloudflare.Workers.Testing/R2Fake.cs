using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Testing;

/// <summary>An in-memory R2 bucket for tests (bodies are buffered, like the real binding in this version).</summary>
public sealed class R2Fake
{
    private sealed record Stored(byte[] Body, string? ContentType, Dictionary<string, string> Custom, long UploadedMs, string ETag);

    private readonly SortedDictionary<string, Stored> _objects = new(StringComparer.Ordinal);

    /// <summary>Gets the keys that exist, in lexicographic order.</summary>
    public IReadOnlyList<string> Keys => _objects.Keys.ToList();

    /// <summary>Reads an object body as text (test assertion).</summary>
    /// <param name="key">The key.</param>
    /// <returns>The text, or <see langword="null"/>.</returns>
    public string? Peek(string key) => _objects.TryGetValue(key, out var o) ? Encoding.UTF8.GetString(o.Body) : null;

    private static string Info(string key, Stored o)
    {
        using var stream = new MemoryStream();
        using (var w = new Utf8JsonWriter(stream))
        {
            w.WriteStartObject();
            w.WriteString("key", key);
            w.WriteNumber("size", o.Body.Length);
            w.WriteString("etag", o.ETag);
            w.WriteNumber("uploaded", o.UploadedMs);
            if (o.ContentType is not null) w.WriteString("contentType", o.ContentType);
            w.WriteStartObject("customMetadata");
            foreach (var (k, v) in o.Custom) w.WriteString(k, v);
            w.WriteEndObject();
            w.WriteEndObject();
        }

        return Encoding.UTF8.GetString(stream.ToArray());
    }

    internal (string Head, byte[] Body) Handle(JsonElement head, byte[] body)
    {
        var op = head.GetProperty("op").GetString();
        var key = head.TryGetProperty("key", out var k) ? k.GetString()! : string.Empty;
        switch (op)
        {
            case "get":
            case "head":
                if (!_objects.TryGetValue(key, out var found)) return ("{\"found\":false}", []);
                return ("{\"found\":true,\"object\":" + Info(key, found) + "}", op == "get" ? found.Body : []);
            case "put":
            {
                var custom = new Dictionary<string, string>(StringComparer.Ordinal);
                if (head.TryGetProperty("customMetadata", out var cm)) foreach (var p in cm.EnumerateObject()) custom[p.Name] = p.Value.GetString() ?? string.Empty;
                var stored = new Stored(body, head.TryGetProperty("contentType", out var ct) ? ct.GetString() : null, custom, ServiceDefaults.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds(), Convert.ToHexString(MD5.HashData(body)).ToLowerInvariant());
                _objects[key] = stored;
                return ("{\"object\":" + Info(key, stored) + "}", []);
            }

            case "delete":
                _objects.Remove(key);
                return ("{\"ok\":true}", []);
            case "list":
            {
                var prefix = head.TryGetProperty("prefix", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString()! : string.Empty;
                var delimiter = head.TryGetProperty("delimiter", out var d) && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
                var limit = head.TryGetProperty("limit", out var l) && l.ValueKind == JsonValueKind.Number ? l.GetInt32() : 1000;
                var after = head.TryGetProperty("cursor", out var c) && c.ValueKind == JsonValueKind.String ? Encoding.UTF8.GetString(Convert.FromBase64String(c.GetString()!)) : null;
                var prefixes = new SortedSet<string>(StringComparer.Ordinal);
                var objects = new List<KeyValuePair<string, Stored>>();
                foreach (var entry in _objects.Where(e => e.Key.StartsWith(prefix, StringComparison.Ordinal) && (after is null || string.CompareOrdinal(e.Key, after) > 0)))
                {
                    var rest = entry.Key[prefix.Length..];
                    var cut = delimiter is null ? -1 : rest.IndexOf(delimiter, StringComparison.Ordinal);
                    if (cut >= 0) prefixes.Add(prefix + rest[..(cut + delimiter!.Length)]);
                    else objects.Add(entry);
                }

                var page = objects.Take(limit).ToList();
                var truncated = objects.Count > limit;
                var sb = new StringBuilder("{\"objects\":[");
                sb.Append(string.Join(",", page.Select(e => Info(e.Key, e.Value))));
                sb.Append("],\"truncated\":").Append(truncated ? "true" : "false");
                if (truncated) sb.Append(",\"cursor\":").Append(JsonSerializer.Serialize(Convert.ToBase64String(Encoding.UTF8.GetBytes(page[^1].Key))));
                sb.Append(",\"delimitedPrefixes\":[").Append(string.Join(",", prefixes.Select(x => JsonSerializer.Serialize(x)))).Append("]}");
                return (sb.ToString(), []);
            }

            default:
                throw new InvalidOperationException("Unknown R2 operation.");
        }
    }
}
