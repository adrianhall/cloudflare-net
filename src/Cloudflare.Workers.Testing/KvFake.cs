using System.Text;
using System.Text.Json;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Testing;

/// <summary>An in-memory Workers KV namespace for tests. Expiry follows <see cref="ServiceDefaults.TimeProvider"/> (the test host's time provider).</summary>
public sealed class KvFake
{
    private sealed record Entry(byte[] Value, string? Metadata, long? ExpirationSeconds);

    private readonly SortedDictionary<string, Entry> _entries = new(StringComparer.Ordinal);

    /// <summary>Gets the keys that exist now (expired keys are not listed), in lexicographic order.</summary>
    public IReadOnlyList<string> Keys => Live().Select(e => e.Key).ToList();

    /// <summary>Stores a text value directly (test arrangement).</summary>
    /// <param name="key">The key.</param>
    /// <param name="value">The value.</param>
    /// <param name="expirationTtl">An optional time to live.</param>
    /// <param name="metadataJson">Optional metadata as JSON.</param>
    /// <returns>This instance.</returns>
    public KvFake Seed(string key, string value, TimeSpan? expirationTtl = null, string? metadataJson = null)
    {
        _entries[key] = new Entry(Encoding.UTF8.GetBytes(value), metadataJson, expirationTtl is { } ttl ? Now() + (long)ttl.TotalSeconds : null);
        return this;
    }

    /// <summary>Reads a value as text (test assertion).</summary>
    /// <param name="key">The key.</param>
    /// <returns>The text, or <see langword="null"/> when absent or expired.</returns>
    public string? Peek(string key) => Find(key) is { } e ? Encoding.UTF8.GetString(e.Value) : null;

    /// <summary>Gets the absolute expiry of a key (test assertion).</summary>
    /// <param name="key">The key.</param>
    /// <returns>The expiry, or <see langword="null"/>.</returns>
    public DateTimeOffset? ExpirationOf(string key) => Find(key)?.ExpirationSeconds is { } s ? DateTimeOffset.FromUnixTimeSeconds(s) : null;

    private static long Now() => ServiceDefaults.TimeProvider.GetUtcNow().ToUnixTimeSeconds();

    private Entry? Find(string key) => _entries.TryGetValue(key, out var e) && (e.ExpirationSeconds is null || e.ExpirationSeconds > Now()) ? e : null;

    private IEnumerable<KeyValuePair<string, Entry>> Live() => _entries.Where(e => e.Value.ExpirationSeconds is null || e.Value.ExpirationSeconds > Now());

    internal (string Head, byte[] Body) Handle(JsonElement head, byte[] body)
    {
        switch (head.GetProperty("op").GetString())
        {
            case "get":
            case "getWithMetadata":
            {
                var e = Find(head.GetProperty("key").GetString()!);
                if (e is null) return ("{\"found\":false}", []);
                var withMetadata = head.GetProperty("op").GetString() == "getWithMetadata";
                return ("{\"found\":true" + (withMetadata ? ",\"metadata\":" + (e.Metadata ?? "null") : string.Empty) + "}", e.Value);
            }

            case "put":
            {
                var key = head.GetProperty("key").GetString()!;
                long? expiration = head.TryGetProperty("expiration", out var x) ? x.GetInt64() : head.TryGetProperty("expirationTtl", out var t) ? Now() + t.GetInt64() : null;
                _entries[key] = new Entry(body, head.TryGetProperty("metadata", out var m) ? m.GetRawText() : null, expiration);
                return ("{\"ok\":true}", []);
            }

            case "delete":
                _entries.Remove(head.GetProperty("key").GetString()!);
                return ("{\"ok\":true}", []);
            case "list":
            {
                var prefix = head.TryGetProperty("prefix", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString()! : string.Empty;
                var limit = head.TryGetProperty("limit", out var l) && l.ValueKind == JsonValueKind.Number ? l.GetInt32() : 1000;
                var after = head.TryGetProperty("cursor", out var c) && c.ValueKind == JsonValueKind.String ? Encoding.UTF8.GetString(Convert.FromBase64String(c.GetString()!)) : null;
                var matching = Live().Where(e => e.Key.StartsWith(prefix, StringComparison.Ordinal) && (after is null || string.CompareOrdinal(e.Key, after) > 0)).ToList();
                var page = matching.Take(limit).ToList();
                var complete = matching.Count <= limit;
                using var stream = new MemoryStream();
                using (var w = new Utf8JsonWriter(stream))
                {
                    w.WriteStartObject();
                    w.WriteStartArray("keys");
                    foreach (var (name, e) in page)
                    {
                        w.WriteStartObject();
                        w.WriteString("name", name);
                        if (e.ExpirationSeconds is { } exp) w.WriteNumber("expiration", exp);
                        if (e.Metadata is not null)
                        {
                            w.WritePropertyName("metadata");
                            w.WriteRawValue(e.Metadata);
                        }

                        w.WriteEndObject();
                    }

                    w.WriteEndArray();
                    w.WriteBoolean("list_complete", complete);
                    if (!complete) w.WriteString("cursor", Convert.ToBase64String(Encoding.UTF8.GetBytes(page[^1].Key)));
                    w.WriteEndObject();
                }

                return (Encoding.UTF8.GetString(stream.ToArray()), []);
            }

            default:
                throw new InvalidOperationException("Unknown KV operation.");
        }
    }
}
