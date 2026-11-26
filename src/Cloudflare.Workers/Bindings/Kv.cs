using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Cloudflare.Workers.Bindings;

/// <summary>Declares a Workers KV namespace binding on an <c>[WorkerEnv]</c> property of type <see cref="KvNamespace"/>.</summary>
/// <param name="resource">The namespace title.</param>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class KvNamespaceAttribute(string resource) : Attribute
{
    /// <summary>Gets the namespace title (the resource name).</summary>
    public string Resource { get; } = resource;

    /// <summary>Gets or sets the env binding name; it defaults to the property name in UPPER_SNAKE_CASE.</summary>
    public string? Name { get; init; }
}

/// <summary>Options of <see cref="KvNamespace.PutAsync(string, string, KvPutOptions?, CancellationToken)"/>.</summary>
public sealed class KvPutOptions
{
    /// <summary>Gets the time to live; at least 60 seconds. Exclusive with <see cref="Expiration"/>.</summary>
    public TimeSpan? ExpirationTtl { get; init; }

    /// <summary>Gets the absolute expiry; at least 60 seconds in the future. Exclusive with <see cref="ExpirationTtl"/>.</summary>
    public DateTimeOffset? Expiration { get; init; }

    /// <summary>Gets the metadata as JSON text (at most 1,024 bytes once serialized).</summary>
    public string? MetadataJson { get; init; }
}

/// <summary>Options of <see cref="KvNamespace.ListAsync"/>.</summary>
public sealed class KvListOptions
{
    /// <summary>Gets the key prefix to list.</summary>
    public string? Prefix { get; init; }

    /// <summary>Gets the page size, 1 to 1,000 (the platform default is 1,000).</summary>
    public int? Limit { get; init; }

    /// <summary>Gets the cursor of a previous page.</summary>
    public string? Cursor { get; init; }
}

/// <summary>A value with its metadata.</summary>
/// <typeparam name="T">The value type.</typeparam>
/// <param name="Value">The value.</param>
/// <param name="MetadataJson">The metadata as JSON text, or <see langword="null"/>.</param>
public sealed record KvValue<T>(T Value, string? MetadataJson)
{
    /// <summary>Reads the metadata with source-generated JSON metadata.</summary>
    /// <typeparam name="TMetadata">The metadata type.</typeparam>
    /// <param name="typeInfo">The type info.</param>
    /// <returns>The metadata, or <see langword="default"/> when there is none.</returns>
    public TMetadata? ReadMetadata<TMetadata>(JsonTypeInfo<TMetadata> typeInfo) => MetadataJson is null ? default : JsonSerializer.Deserialize(MetadataJson, typeInfo);
}

/// <summary>A key of a listing.</summary>
/// <param name="Name">The key.</param>
/// <param name="Expiration">The absolute expiry, if set.</param>
/// <param name="MetadataJson">The metadata as JSON text, if set.</param>
public sealed record KvKey(string Name, DateTimeOffset? Expiration, string? MetadataJson);

/// <summary>One page of a listing.</summary>
/// <param name="Keys">The keys, in lexicographic order.</param>
/// <param name="ListComplete">Whether this is the last page.</param>
/// <param name="Cursor">The cursor of the next page when <paramref name="ListComplete"/> is false.</param>
public sealed record KvListResult(IReadOnlyList<KvKey> Keys, bool ListComplete, string? Cursor);

/// <summary>A Workers KV namespace. Create it through the generated <c>Env</c> (<c>[KvNamespace("cache")]</c>).</summary>
public readonly struct KvNamespace
{
    /// <summary>The largest key in UTF-8 bytes.</summary>
    public const int MaxKeyBytes = 512;

    /// <summary>The largest value in bytes.</summary>
    public const int MaxValueBytes = 25 * 1024 * 1024;

    /// <summary>The largest metadata JSON in UTF-8 bytes.</summary>
    public const int MaxMetadataBytes = 1024;

    private const string Kind = "kv";
    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Initializes a binding wrapper. For generated code.</summary>
    /// <param name="envHandle">The host handle of the platform <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public KvNamespace(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    private string Binding => _binding ?? throw new MissingBindingException("The KV namespace binding is not initialised.");

    /// <summary>Reads a value as text.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The text, or <see langword="null"/> when the key does not exist.</returns>
    public async ValueTask<string?> GetAsync(string key, CancellationToken ct = default) =>
        await GetBytesAsync(key, ct).ConfigureAwait(false) is { } bytes ? Encoding.UTF8.GetString(bytes) : null;

    /// <summary>Reads a value as JSON.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="key">The key.</param>
    /// <param name="typeInfo">Source-generated JSON metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The value, or <see langword="default"/> when the key does not exist.</returns>
    public async ValueTask<T?> GetAsync<T>(string key, JsonTypeInfo<T> typeInfo, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return await GetBytesAsync(key, ct).ConfigureAwait(false) is { } bytes ? JsonSerializer.Deserialize(bytes, typeInfo) : default;
    }

    /// <summary>Reads a value as bytes.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The bytes, or <see langword="null"/> when the key does not exist.</returns>
    public async ValueTask<byte[]?> GetBytesAsync(string key, CancellationToken ct = default)
    {
        ValidateKey(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "get");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
        return response.Head.GetProperty("found").GetBoolean() ? response.Body : null;
    }

    /// <summary>Reads a value and its metadata.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The value with its metadata, or <see langword="null"/> when the key does not exist.</returns>
    public async ValueTask<KvValue<byte[]>?> GetWithMetadataAsync(string key, CancellationToken ct = default)
    {
        ValidateKey(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "getWithMetadata");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
        if (!response.Head.GetProperty("found").GetBoolean()) return null;
        return new KvValue<byte[]>(response.Body, response.Head.TryGetProperty("metadata", out var m) && m.ValueKind != JsonValueKind.Null ? m.GetRawText() : null);
    }

    /// <summary>Writes a text value.</summary>
    /// <param name="key">The key.</param>
    /// <param name="value">The value.</param>
    /// <param name="options">Expiry and metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the write was accepted.</returns>
    public ValueTask PutAsync(string key, string value, KvPutOptions? options = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(value);
        return PutAsync(key, Encoding.UTF8.GetBytes(value), options, ct);
    }

    /// <summary>Writes a JSON value.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="key">The key.</param>
    /// <param name="value">The value.</param>
    /// <param name="typeInfo">Source-generated JSON metadata.</param>
    /// <param name="options">Expiry and metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the write was accepted.</returns>
    public ValueTask PutAsync<T>(string key, T value, JsonTypeInfo<T> typeInfo, KvPutOptions? options = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return PutAsync(key, JsonSerializer.SerializeToUtf8Bytes(value, typeInfo), options, ct);
    }

    /// <summary>Writes a binary value.</summary>
    /// <param name="key">The key.</param>
    /// <param name="value">The value, at most 25 MiB.</param>
    /// <param name="options">Expiry and metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the write was accepted.</returns>
    public async ValueTask PutAsync(string key, byte[] value, KvPutOptions? options = null, CancellationToken ct = default)
    {
        ValidateKey(key);
        ArgumentNullException.ThrowIfNull(value);
        if (value.Length > MaxValueBytes) throw new ArgumentException($"A KV value is at most {MaxValueBytes} bytes; this one has {value.Length}.", nameof(value));
        if (options?.ExpirationTtl is not null && options.Expiration is not null) throw new ArgumentException("Set either ExpirationTtl or Expiration, not both.", nameof(options));
        if (options?.ExpirationTtl is { } t && t < TimeSpan.FromSeconds(60)) throw new ArgumentOutOfRangeException(nameof(options), "ExpirationTtl must be at least 60 seconds.");
        if (options?.MetadataJson is { } metadata)
        {
            if (Encoding.UTF8.GetByteCount(metadata) > MaxMetadataBytes) throw new ArgumentException($"KV metadata is at most {MaxMetadataBytes} bytes of JSON.", nameof(options));
            using var _ = JsonDocument.Parse(metadata); // must be valid JSON
        }

        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "put");
            w.WriteString("key", key);
            if (options?.ExpirationTtl is { } ttl2) w.WriteNumber("expirationTtl", (long)ttl2.TotalSeconds);
            if (options?.Expiration is { } exp) w.WriteNumber("expiration", exp.ToUnixTimeSeconds());
            if (options?.MetadataJson is { } md)
            {
                w.WritePropertyName("metadata");
                w.WriteRawValue(md);
            }
        }), value, ct).ConfigureAwait(false);
    }

    /// <summary>Deletes a key. Deleting a missing key is not an error.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the delete was accepted.</returns>
    public async ValueTask DeleteAsync(string key, CancellationToken ct = default)
    {
        ValidateKey(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "delete");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
    }

    /// <summary>Lists keys, one page at a time, in lexicographic order.</summary>
    /// <param name="options">Prefix, page size and cursor.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>One page; pass <see cref="KvListResult.Cursor"/> back in <see cref="KvListOptions.Cursor"/> for the next.</returns>
    public async ValueTask<KvListResult> ListAsync(KvListOptions? options = null, CancellationToken ct = default)
    {
        if (options?.Limit is { } limit && limit is < 1 or > 1000) throw new ArgumentOutOfRangeException(nameof(options), "The KV list limit is 1 to 1,000.");
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "list");
            if (options?.Prefix is { } prefix) w.WriteString("prefix", prefix);
            if (options?.Limit is { } l) w.WriteNumber("limit", l);
            if (options?.Cursor is { } cursor) w.WriteString("cursor", cursor);
        }), default, ct).ConfigureAwait(false);
        var keys = new List<KvKey>();
        foreach (var k in response.Head.GetProperty("keys").EnumerateArray())
        {
            DateTimeOffset? expiration = k.TryGetProperty("expiration", out var e) && e.ValueKind == JsonValueKind.Number ? DateTimeOffset.FromUnixTimeSeconds(e.GetInt64()) : null;
            var metadata = k.TryGetProperty("metadata", out var m) && m.ValueKind != JsonValueKind.Null ? m.GetRawText() : null;
            keys.Add(new KvKey(k.GetProperty("name").GetString()!, expiration, metadata));
        }

        var complete = response.Head.GetProperty("list_complete").GetBoolean();
        var next = response.Head.TryGetProperty("cursor", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
        return new KvListResult(keys, complete, complete ? null : next);
    }

    private static void ValidateKey(string key)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        if (Encoding.UTF8.GetByteCount(key) > MaxKeyBytes) throw new ArgumentException($"A KV key is at most {MaxKeyBytes} bytes.", nameof(key));
        if (key is "." or "..") throw new ArgumentException("A KV key cannot be '.' or '..'.", nameof(key));
    }
}
