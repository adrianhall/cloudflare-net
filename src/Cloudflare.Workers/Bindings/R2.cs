using System.Text;
using System.Text.Json;

namespace Cloudflare.Workers.Bindings;

/// <summary>Declares an R2 bucket binding on an <c>[WorkerEnv]</c> property of type <see cref="R2Bucket"/>.</summary>
/// <param name="resource">The bucket name.</param>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class R2BucketAttribute(string resource) : Attribute
{
    /// <summary>Gets the bucket name (the resource name).</summary>
    public string Resource { get; } = resource;

    /// <summary>Gets or sets the env binding name; it defaults to the property name in UPPER_SNAKE_CASE.</summary>
    public string? Name { get; init; }
}

/// <summary>The metadata of a stored object.</summary>
/// <param name="Key">The object key.</param>
/// <param name="Size">The size in bytes.</param>
/// <param name="ETag">The entity tag.</param>
/// <param name="Uploaded">When the object was uploaded.</param>
/// <param name="ContentType">The content type, if one was set.</param>
/// <param name="CustomMetadata">The custom metadata.</param>
public record R2ObjectInfo(string Key, long Size, string ETag, DateTimeOffset Uploaded, string? ContentType, IReadOnlyDictionary<string, string> CustomMetadata);

/// <summary>A stored object with its body (buffered in memory: R2 bodies are not streamed in this version).</summary>
public sealed record R2Object : R2ObjectInfo
{
    internal R2Object(R2ObjectInfo info, byte[] body)
        : base(info)
    {
        Body = body;
    }

    /// <summary>Gets the body.</summary>
    public byte[] Body { get; }

    /// <summary>Gets the body decoded as UTF-8 text.</summary>
    /// <returns>The text.</returns>
    public string ReadAsString() => Encoding.UTF8.GetString(Body);
}

/// <summary>Options of the put operations.</summary>
public sealed class R2PutOptions
{
    /// <summary>Gets the content type stored with the object.</summary>
    public string? ContentType { get; init; }

    /// <summary>Gets custom metadata (string values).</summary>
    public IReadOnlyDictionary<string, string>? CustomMetadata { get; init; }
}

/// <summary>Options of <see cref="R2Bucket.ListAsync"/>.</summary>
public sealed class R2ListOptions
{
    /// <summary>Gets the key prefix.</summary>
    public string? Prefix { get; init; }

    /// <summary>Gets the page size, 1 to 1,000.</summary>
    public int? Limit { get; init; }

    /// <summary>Gets the cursor of a previous page.</summary>
    public string? Cursor { get; init; }

    /// <summary>Gets the delimiter that groups keys into prefixes.</summary>
    public string? Delimiter { get; init; }
}

/// <summary>One page of an R2 listing.</summary>
/// <param name="Objects">The objects of the page.</param>
/// <param name="Truncated">Whether more results follow.</param>
/// <param name="Cursor">The cursor of the next page when truncated.</param>
/// <param name="DelimitedPrefixes">The prefixes grouped by the delimiter.</param>
public sealed record R2ListResult(IReadOnlyList<R2ObjectInfo> Objects, bool Truncated, string? Cursor, IReadOnlyList<string> DelimitedPrefixes);

/// <summary>An R2 bucket (bodies are buffered). Create it through the generated <c>Env</c> (<c>[R2Bucket("uploads")]</c>).</summary>
public readonly struct R2Bucket
{
    private const string Kind = "r2";
    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Initializes a binding wrapper. For generated code.</summary>
    /// <param name="envHandle">The host handle of the platform <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public R2Bucket(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    private string Binding => _binding ?? throw new MissingBindingException("The R2 bucket binding is not initialised.");

    /// <summary>Reads an object with its body.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The object, or <see langword="null"/> when the key does not exist.</returns>
    public async ValueTask<R2Object?> GetAsync(string key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "get");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
        return response.Head.GetProperty("found").GetBoolean() ? new R2Object(ReadInfo(response.Head.GetProperty("object")), response.Body) : null;
    }

    /// <summary>Reads the metadata of an object without its body.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The metadata, or <see langword="null"/> when the key does not exist.</returns>
    public async ValueTask<R2ObjectInfo?> HeadAsync(string key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "head");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
        return response.Head.GetProperty("found").GetBoolean() ? ReadInfo(response.Head.GetProperty("object")) : null;
    }

    /// <summary>Writes an object from text (UTF-8).</summary>
    /// <param name="key">The key.</param>
    /// <param name="value">The text.</param>
    /// <param name="options">Content type and custom metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The stored object's metadata.</returns>
    public ValueTask<R2ObjectInfo> PutAsync(string key, string value, R2PutOptions? options = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(value);
        return PutAsync(key, Encoding.UTF8.GetBytes(value), options, ct);
    }

    /// <summary>Writes an object from bytes.</summary>
    /// <param name="key">The key.</param>
    /// <param name="value">The bytes.</param>
    /// <param name="options">Content type and custom metadata.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>The stored object's metadata.</returns>
    public async ValueTask<R2ObjectInfo> PutAsync(string key, byte[] value, R2PutOptions? options = null, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        ArgumentNullException.ThrowIfNull(value);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "put");
            w.WriteString("key", key);
            if (options?.ContentType is { } contentType) w.WriteString("contentType", contentType);
            if (options?.CustomMetadata is { Count: > 0 } custom)
            {
                w.WriteStartObject("customMetadata");
                foreach (var (k, v) in custom) w.WriteString(k, v);
                w.WriteEndObject();
            }
        }), value, ct).ConfigureAwait(false);
        return ReadInfo(response.Head.GetProperty("object"));
    }

    /// <summary>Deletes an object. Deleting a missing key is not an error.</summary>
    /// <param name="key">The key.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the delete was accepted.</returns>
    public async ValueTask DeleteAsync(string key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "delete");
            w.WriteString("key", key);
        }), default, ct).ConfigureAwait(false);
    }

    /// <summary>Lists objects, one page at a time.</summary>
    /// <param name="options">Prefix, page size, cursor and delimiter.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>One page.</returns>
    public async ValueTask<R2ListResult> ListAsync(R2ListOptions? options = null, CancellationToken ct = default)
    {
        if (options?.Limit is { } limit && limit is < 1 or > 1000) throw new ArgumentOutOfRangeException(nameof(options), "The R2 list limit is 1 to 1,000.");
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "list");
            if (options?.Prefix is { } prefix) w.WriteString("prefix", prefix);
            if (options?.Limit is { } l) w.WriteNumber("limit", l);
            if (options?.Cursor is { } cursor) w.WriteString("cursor", cursor);
            if (options?.Delimiter is { } delimiter) w.WriteString("delimiter", delimiter);
        }), default, ct).ConfigureAwait(false);
        var objects = response.Head.GetProperty("objects").EnumerateArray().Select(ReadInfo).ToList();
        var truncated = response.Head.GetProperty("truncated").GetBoolean();
        var cursorValue = response.Head.TryGetProperty("cursor", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
        var prefixes = response.Head.TryGetProperty("delimitedPrefixes", out var dp) ? dp.EnumerateArray().Select(x => x.GetString()!).ToList() : [];
        return new R2ListResult(objects, truncated, truncated ? cursorValue : null, prefixes);
    }

    private static R2ObjectInfo ReadInfo(JsonElement o)
    {
        var custom = new Dictionary<string, string>(StringComparer.Ordinal);
        if (o.TryGetProperty("customMetadata", out var cm) && cm.ValueKind == JsonValueKind.Object)
        {
            foreach (var p in cm.EnumerateObject()) custom[p.Name] = p.Value.GetString() ?? string.Empty;
        }

        return new R2ObjectInfo(
            o.GetProperty("key").GetString()!,
            o.GetProperty("size").GetInt64(),
            o.GetProperty("etag").GetString() ?? string.Empty,
            DateTimeOffset.FromUnixTimeMilliseconds(o.GetProperty("uploaded").GetInt64()),
            o.TryGetProperty("contentType", out var ct) && ct.ValueKind == JsonValueKind.String ? ct.GetString() : null,
            custom);
    }
}
