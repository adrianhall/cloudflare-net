using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers;

/// <summary>An incoming HTTP request. The body is buffered by the host before the handler runs.</summary>
public abstract class WorkerRequest
{
    /// <summary>Gets the HTTP method in upper case.</summary>
    public abstract string Method { get; }

    /// <summary>Gets the absolute request URL.</summary>
    public abstract Uri Url { get; }

    /// <summary>Gets the raw (still percent-encoded) path, starting with <c>/</c>.</summary>
    public abstract string Path { get; }

    /// <summary>Gets the decoded query string.</summary>
    public abstract Cloudflare.Workers.Http.QueryCollection Query { get; }

    /// <summary>Gets the request headers (case-insensitive).</summary>
    public abstract Cloudflare.Workers.Http.HeadersCollection Headers { get; }

    /// <summary>Reads the body as UTF-8 text.</summary>
    /// <returns>The body text, empty when there is no body.</returns>
    public abstract ValueTask<string> ReadAsStringAsync();

    /// <summary>Reads the body as bytes.</summary>
    /// <returns>The body bytes, empty when there is no body.</returns>
    public abstract ValueTask<byte[]> ReadAsBytesAsync();

    /// <summary>Deserializes the body as JSON with source-generated metadata (no reflection).</summary>
    /// <typeparam name="T">The target type.</typeparam>
    /// <param name="typeInfo">The type info from a <see cref="System.Text.Json.Serialization.JsonSerializerContext"/>.</param>
    /// <returns>The value, or <see langword="null"/> for a JSON <c>null</c>.</returns>
    /// <exception cref="JsonException">The body is not valid JSON for <typeparamref name="T"/>.</exception>
    public async ValueTask<T?> ReadFromJsonAsync<T>(JsonTypeInfo<T> typeInfo)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return JsonSerializer.Deserialize(await ReadAsBytesAsync().ConfigureAwait(false), typeInfo);
    }

    /// <summary>Creates a response for this request.</summary>
    /// <param name="status">The status code.</param>
    /// <returns>A new response.</returns>
    public WorkerResponse CreateResponse(HttpStatusCode status = HttpStatusCode.OK) => new BufferedWorkerResponse(status);
}
