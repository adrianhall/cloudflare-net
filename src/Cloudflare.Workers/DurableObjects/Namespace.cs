using System.ComponentModel;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>A Durable Object namespace. Create it through the generated <c>Env</c> (<c>[DurableObjectBinding] public partial DurableObjectNamespace&lt;Counter&gt; Counters</c>).</summary>
/// <typeparam name="T">The object class.</typeparam>
public readonly struct DurableObjectNamespace<T>
    where T : DurableObject
{
    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Initializes a binding wrapper. For generated code.</summary>
    /// <param name="envHandle">The host handle of the platform <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public DurableObjectNamespace(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    private string Binding => _binding ?? throw new Bindings.MissingBindingException("The Durable Object namespace binding is not initialised.");

    /// <summary>Gets the id derived from a name: the same name is always the same object.</summary>
    /// <param name="name">The name.</param>
    /// <returns>The id.</returns>
    public DurableObjectId IdFromName(string name)
    {
        ArgumentException.ThrowIfNullOrEmpty(name);
        return new DurableObjectId(_envHandle, Binding, isName: true, name);
    }

    /// <summary>Gets the id of a platform id string.</summary>
    /// <param name="id">The 64-hex-digit id string.</param>
    /// <returns>The id.</returns>
    public DurableObjectId IdFromString(string id)
    {
        ArgumentException.ThrowIfNullOrEmpty(id);
        return new DurableObjectId(_envHandle, Binding, isName: false, id);
    }

    /// <summary>Creates a new unique id.</summary>
    /// <param name="options">The jurisdiction.</param>
    /// <returns>The id.</returns>
    public DurableObjectId NewUniqueId(DurableObjectOptions? options = null) =>
        new(_envHandle, Binding, isName: false, HostBridge.Current.DoNewId(_envHandle, Binding, options?.Jurisdiction));

    /// <summary>Gets the stub of the object with an id.</summary>
    /// <param name="id">The id.</param>
    /// <param name="options">The location hint.</param>
    /// <returns>The stub.</returns>
    public DurableObjectStub<T> Get(DurableObjectId id, GetOptions? options = null) => new(id, options?.LocationHint);

    /// <summary>Gets the stub of the object with a name.</summary>
    /// <param name="name">The name.</param>
    /// <param name="options">The location hint.</param>
    /// <returns>The stub.</returns>
    public DurableObjectStub<T> GetByName(string name, GetOptions? options = null) => Get(IdFromName(name), options);
}

/// <summary>A reference to one Durable Object. RPC methods are extension methods the generator emits for each object class.</summary>
/// <typeparam name="T">The object class.</typeparam>
public readonly struct DurableObjectStub<T>
    where T : DurableObject
{
    private readonly string? _locationHint;

    internal DurableObjectStub(DurableObjectId id, string? locationHint)
    {
        Id = id;
        _locationHint = locationHint;
    }

    /// <summary>Gets the object's id.</summary>
    public DurableObjectId Id { get; }

    /// <summary>Forwards an HTTP request to the object's <see cref="DurableObject.FetchAsync"/>. The body is buffered.</summary>
    /// <param name="request">The request.</param>
    /// <returns>The object's response.</returns>
    /// <exception cref="DurableObjectException">The call failed; <see cref="DurableObjectException.Reason"/> says why when the host rejected it.</exception>
    public async ValueTask<WorkerResponse> FetchAsync(WorkerRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        var frame = FrameCodec.EncodeRequest(request.Method, request.Url.AbsoluteUri, request.Headers, await request.ReadAsBytesAsync().ConfigureAwait(false));
        var bridge = HostBridge.Current;
        try
        {
            var id = await bridge.DoFetchAsync(Id.EnvHandle, Id.Binding, Id.IsName, Id.Value, _locationHint, frame).ConfigureAwait(false);
            var decoded = FrameCodec.DecodeResponse(bridge.TakeBytes(id));
            bridge.ReleaseResult(id);
            var response = new BufferedWorkerResponse((System.Net.HttpStatusCode)decoded.Status);
            foreach (var (name, value) in decoded.Headers) response.Headers.Add(name, value);
            response.WriteBytes(decoded.Body, response.Headers["content-type"] ?? "application/octet-stream");
            return response;
        }
        catch (Exception e) when (e is not DurableObjectException and not OperationCanceledException)
        {
            throw DurableObjectException.From(e.Message);
        }
    }

    /// <summary>Calls an RPC method by id with JSON arguments. For generated code.</summary>
    /// <param name="methodId">The method id of the manifest.</param>
    /// <param name="argsJson">A JSON array of the arguments.</param>
    /// <returns>The JSON result.</returns>
    /// <exception cref="DurableObjectException">The call failed; <see cref="DurableObjectException.Reason"/> says why when the host rejected it.</exception>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public async ValueTask<string> InvokeAsync(int methodId, string argsJson)
    {
        try
        {
            return await HostBridge.Current.DoRpcAsync(Id.EnvHandle, Id.Binding, Id.IsName, Id.Value, _locationHint, methodId, argsJson).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not DurableObjectException and not OperationCanceledException)
        {
            throw DurableObjectException.From(e.Message);
        }
    }
}
