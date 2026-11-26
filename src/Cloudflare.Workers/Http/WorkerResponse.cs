using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Cloudflare.Workers.Http;

namespace Cloudflare.Workers;

/// <summary>An outgoing HTTP response. The body is buffered and handed to the host in one piece.</summary>
public abstract class WorkerResponse
{
    private byte[] _body = [];

    /// <summary>Initializes a new instance.</summary>
    /// <param name="status">The initial status code.</param>
    protected WorkerResponse(HttpStatusCode status) => StatusCode = status;

    /// <summary>Gets or sets the status code.</summary>
    public HttpStatusCode StatusCode { get; set; }

    /// <summary>Gets the response headers.</summary>
    public HeadersCollection Headers { get; } = new();

    internal byte[] Body => _body;

    /// <summary>Sets the body to UTF-8 text and the <c>Content-Type</c> header.</summary>
    /// <param name="text">The body text.</param>
    /// <param name="contentType">The content type.</param>
    public void WriteString(string text, string contentType = "text/plain; charset=utf-8")
    {
        ArgumentNullException.ThrowIfNull(text);
        _body = Encoding.UTF8.GetBytes(text);
        Headers.Set("content-type", contentType);
    }

    /// <summary>Serializes a value as the JSON body with source-generated metadata (no reflection) and sets <c>Content-Type: application/json</c>.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="value">The value.</param>
    /// <param name="typeInfo">The type info from a <see cref="System.Text.Json.Serialization.JsonSerializerContext"/>.</param>
    /// <param name="status">A status code to set, or <see langword="null"/> to keep the current one.</param>
    public void WriteAsJson<T>(T value, JsonTypeInfo<T> typeInfo, HttpStatusCode? status = null)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        _body = JsonSerializer.SerializeToUtf8Bytes(value, typeInfo);
        Headers.Set("content-type", "application/json");
        if (status is { } s) StatusCode = s;
    }

    /// <summary>Sets the body to raw bytes and the <c>Content-Type</c> header.</summary>
    /// <param name="bytes">The body bytes (copied).</param>
    /// <param name="contentType">The content type.</param>
    public void WriteBytes(ReadOnlySpan<byte> bytes, string contentType = "application/octet-stream")
    {
        _body = bytes.ToArray();
        Headers.Set("content-type", contentType);
    }

    /// <summary>Turns the response into a redirect.</summary>
    /// <param name="location">The target URL.</param>
    /// <param name="permanent"><see langword="true"/> for 308, otherwise 307.</param>
    public void Redirect(string location, bool permanent = false)
    {
        ArgumentException.ThrowIfNullOrEmpty(location);
        StatusCode = permanent ? HttpStatusCode.PermanentRedirect : HttpStatusCode.TemporaryRedirect;
        Headers.Set("location", location);
    }
}
