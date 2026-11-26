using System.Net;
using Cloudflare.Workers.Http;

namespace Cloudflare.Workers.Testing;

/// <summary>A request the Worker sent through <c>IFetch</c>.</summary>
/// <param name="Url">The absolute URL.</param>
/// <param name="Method">The method.</param>
/// <param name="Headers">The request headers.</param>
/// <param name="Body">The request body (empty when none).</param>
public sealed record FakeFetchRequest(string Url, string Method, HeadersCollection Headers, byte[] Body);

/// <summary>A scripted response.</summary>
/// <param name="Status">The status code.</param>
/// <param name="Body">The body text.</param>
/// <param name="Headers">Response headers.</param>
public sealed record FakeFetchResponse(int Status, string Body = "", IReadOnlyDictionary<string, string>? Headers = null)
{
    /// <summary>Creates a 200 response with a body.</summary>
    /// <param name="body">The body text.</param>
    /// <returns>The response.</returns>
    public static FakeFetchResponse Ok(string body) => new((int)HttpStatusCode.OK, body);
}

/// <summary>Scripts the Worker's outbound HTTP: routes by URL prefix, records every request. Unmatched requests fail the call like an unreachable host.</summary>
public sealed class FakeFetch
{
    private readonly List<(string Prefix, Func<FakeFetchRequest, FakeFetchResponse> Handler)> _routes = [];
    private readonly List<FakeFetchRequest> _requests = [];

    /// <summary>Gets the requests received so far, in order.</summary>
    public IReadOnlyList<FakeFetchRequest> Requests => _requests;

    /// <summary>Answers requests whose URL starts with a prefix.</summary>
    /// <param name="urlPrefix">The URL prefix.</param>
    /// <param name="handler">Produces the response.</param>
    /// <returns>This instance.</returns>
    public FakeFetch Route(string urlPrefix, Func<FakeFetchRequest, FakeFetchResponse> handler)
    {
        _routes.Add((urlPrefix, handler));
        return this;
    }

    /// <summary>Answers requests whose URL starts with a prefix with a fixed response.</summary>
    /// <param name="urlPrefix">The URL prefix.</param>
    /// <param name="response">The response.</param>
    /// <returns>This instance.</returns>
    public FakeFetch Respond(string urlPrefix, FakeFetchResponse response) => Route(urlPrefix, _ => response);

    internal FakeFetchResponse Handle(FakeFetchRequest request)
    {
        _requests.Add(request);
        foreach (var (prefix, handler) in _routes.AsEnumerable().Reverse())
        {
            if (request.Url.StartsWith(prefix, StringComparison.Ordinal)) return handler(request);
        }

        throw new HttpRequestException($"FakeFetch has no route for {request.Method} {request.Url}.");
    }
}
