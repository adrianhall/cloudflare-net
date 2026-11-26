using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Http;

/// <summary>How a <see cref="IFetch"/> call treats redirect responses.</summary>
public enum RedirectMode
{
    /// <summary>Follow redirects automatically.</summary>
    Follow,

    /// <summary>Return the redirect response to the caller.</summary>
    Manual,

    /// <summary>Fail on a redirect.</summary>
    Error,
}

/// <summary>Options of an outbound HTTP call.</summary>
public sealed class FetchOptions
{
    /// <summary>Gets the HTTP method.</summary>
    public string Method { get; init; } = "GET";

    /// <summary>Gets the request headers.</summary>
    public HeadersCollection? Headers { get; init; }

    /// <summary>Gets the request body.</summary>
    public ReadOnlyMemory<byte> Body { get; init; }

    /// <summary>Gets the timeout after which the call is aborted.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Gets the redirect handling.</summary>
    public RedirectMode Redirect { get; init; }
}

/// <summary>The response of an outbound HTTP call. The body is buffered.</summary>
public sealed class FetchResponse
{
    private readonly byte[] _body;

    internal FetchResponse(int status, HeadersCollection headers, byte[] body)
    {
        Status = status;
        Headers = headers;
        _body = body;
    }

    /// <summary>Gets the HTTP status code.</summary>
    public int Status { get; }

    /// <summary>Gets a value indicating whether the status is in the 200-299 range.</summary>
    public bool Ok => Status is >= 200 and <= 299;

    /// <summary>Gets the response headers.</summary>
    public HeadersCollection Headers { get; }

    /// <summary>Reads the body as UTF-8 text.</summary>
    /// <returns>The text.</returns>
    public ValueTask<string> ReadAsStringAsync() => new(Encoding.UTF8.GetString(_body));

    /// <summary>Reads the body bytes.</summary>
    /// <returns>A copy of the body.</returns>
    public ValueTask<byte[]> ReadAsBytesAsync() => new((byte[])_body.Clone());

    /// <summary>Deserializes the body as JSON with source-generated metadata.</summary>
    /// <typeparam name="T">The target type.</typeparam>
    /// <param name="typeInfo">The type info from a <see cref="System.Text.Json.Serialization.JsonSerializerContext"/>.</param>
    /// <returns>The value.</returns>
    public ValueTask<T?> ReadFromJsonAsync<T>(JsonTypeInfo<T> typeInfo)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return new(JsonSerializer.Deserialize(_body, typeInfo));
    }
}

/// <summary>Outbound HTTP. Injectable and fakeable (DEC-36).</summary>
public interface IFetch
{
    /// <summary>Sends a request.</summary>
    /// <param name="url">The absolute URL.</param>
    /// <param name="options">Options, or <see langword="null"/> for a plain GET.</param>
    /// <param name="ct">Cancels the call (the host aborts the underlying fetch).</param>
    /// <returns>The buffered response.</returns>
    ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? options = null, CancellationToken ct = default);
}

/// <summary>The default <see cref="IFetch"/>, built on the host's <c>fetch</c> through <see cref="HostBridge"/>.</summary>
public sealed class Fetch : IFetch
{
    private static int s_nextController;

    /// <summary>Gets the shared instance.</summary>
    public static Fetch Default { get; } = new();

    /// <inheritdoc/>
    public async ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? options = null, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(url);
        options ??= new FetchOptions();
        ct.ThrowIfCancellationRequested();

        var bridge = HostBridge.Current;
        var controller = ++s_nextController;
        using var timeout = options.Timeout is { } limit ? new CancellationTokenSource(limit) : null;
        using var linked = timeout is null ? null : CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        var token = linked?.Token ?? ct;
        using var registration = token.Register(() => bridge.AbortFetch(controller));

        var headers = new StringBuilder();
        if (options.Headers is { } h)
        {
            foreach (var header in h) headers.Append(header.Key).Append(':').Append(header.Value).Append('\n');
        }

        var redirect = options.Redirect switch { RedirectMode.Manual => "manual", RedirectMode.Error => "error", _ => "follow" };
        byte[]? body = options.Body.IsEmpty ? null : options.Body.ToArray();
        byte[] frame;
        try
        {
            frame = await bridge.FetchAsync(url, options.Method, headers.ToString(), body, redirect, controller).ConfigureAwait(false);
        }
        catch when (token.IsCancellationRequested)
        {
            throw new OperationCanceledException(token);
        }

        var decoded = FrameCodec.DecodeResponse(frame);
        return new FetchResponse(decoded.Status, decoded.Headers, decoded.Body);
    }
}
