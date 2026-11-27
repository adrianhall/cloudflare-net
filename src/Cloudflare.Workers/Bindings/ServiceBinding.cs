using System.Net;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Bindings;

/// <summary>
/// Declares a service binding (a call to another Worker, JavaScript or .NET) on an <c>[WorkerEnv]</c> property of type <see cref="ServiceBinding"/> (US-ENV-08, fetch only).
/// The resource is the name of the bound Worker; the env binding name is the UPPER_SNAKE name of the property unless <see cref="Name"/> overrides it (DEC-30).
/// </summary>
/// <param name="resource">The name of the Worker to bind (<c>bindings.worker({ worker })</c> in the generated fragment).</param>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class ServiceBindingAttribute(string resource) : Attribute
{
    /// <summary>Gets the name of the bound Worker.</summary>
    public string Resource { get; } = resource;

    /// <summary>Gets or sets the env binding name when it must differ from the UPPER_SNAKE name of the property.</summary>
    public string? Name { get; init; }
}

/// <summary>
/// A service binding: <c>env.NAME.fetch(request)</c> of another Worker. The call is an outbound call like a Durable Object fetch: the caller does not hold the call lock
/// while it waits for the answer beyond the park rules, and a callee in the same isolate (a self binding) is lent the caller's ticket (DEC-73). Typed RPC is not part of v1.
/// </summary>
public readonly struct ServiceBinding
{
    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Creates the binding. For the generated code.</summary>
    /// <param name="envHandle">The host handle of the env.</param>
    /// <param name="binding">The env binding name.</param>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public ServiceBinding(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    private string Binding => _binding ?? throw new MissingBindingException("The service binding is not initialised.");

    /// <summary>Sends a request to the bound Worker.</summary>
    /// <param name="request">The request; its URL is passed on as it is (the callee sees this URL).</param>
    /// <returns>The buffered response of the bound Worker, to return from the handler as it is (a proxy).</returns>
    public async ValueTask<WorkerResponse> FetchAsync(WorkerRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        return await SendAsync(FrameCodec.EncodeRequest(request.Method, request.Url.AbsoluteUri, request.Headers, await request.ReadAsBytesAsync().ConfigureAwait(false))).ConfigureAwait(false);
    }

    /// <summary>Sends a request built from a URL and options to the bound Worker (spec §7.3: the answer is a <see cref="FetchResponse"/> you can read).</summary>
    /// <param name="url">The absolute URL (the callee sees it; the host part does not select a server).</param>
    /// <param name="options">Method, headers and body; a GET without a body when <see langword="null"/>. <c>Timeout</c> and <c>Redirect</c> do not apply to a service call.</param>
    /// <param name="ct">Cancels the wait before the call starts.</param>
    /// <returns>The buffered response of the bound Worker.</returns>
    public async ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? options = null, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(url);
        ct.ThrowIfCancellationRequested();
        options ??= new FetchOptions();
        var bridge = HostBridge.Current;
        var id = await bridge.ServiceFetchAsync(_envHandle, Binding, FrameCodec.EncodeRequest(options.Method, url, options.Headers ?? new HeadersCollection(), options.Body.Span)).ConfigureAwait(false);
        var decoded = FrameCodec.DecodeResponse(bridge.TakeBytes(id));
        bridge.ReleaseResult(id);
        return new FetchResponse(decoded.Status, decoded.Headers, decoded.Body);
    }

    private async ValueTask<WorkerResponse> SendAsync(byte[] frame)
    {
        var bridge = HostBridge.Current;
        var id = await bridge.ServiceFetchAsync(_envHandle, Binding, frame).ConfigureAwait(false);
        var decoded = FrameCodec.DecodeResponse(bridge.TakeBytes(id));
        bridge.ReleaseResult(id);
        var response = new BufferedWorkerResponse((HttpStatusCode)decoded.Status);
        foreach (var (name, value) in decoded.Headers) response.Headers.Add(name, value);
        response.WriteBytes(decoded.Body, response.Headers["content-type"] ?? "application/octet-stream");
        return response;
    }
}
