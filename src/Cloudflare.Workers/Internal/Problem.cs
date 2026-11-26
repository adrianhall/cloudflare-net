using System.ComponentModel;
using System.Globalization;
using System.Net;

namespace Cloudflare.Workers.Internal;

/// <summary><c>application/problem+json</c> responses produced by the framework.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class Problem
{
    /// <summary>Creates a problem response with a fixed, detail-free body.</summary>
    /// <param name="request">The request being answered.</param>
    /// <param name="status">The status code.</param>
    /// <returns>The response.</returns>
    public static WorkerResponse Create(WorkerRequest request, HttpStatusCode status)
    {
        var response = request.CreateResponse(status);
        response.StatusCode = status;
        response.WriteString(Body(status), "application/problem+json");
        return response;
    }

    /// <summary>Creates a 405 response with an <c>Allow</c> header.</summary>
    /// <param name="request">The request being answered.</param>
    /// <param name="allow">The allowed methods, comma separated.</param>
    /// <returns>The response.</returns>
    public static WorkerResponse MethodNotAllowed(WorkerRequest request, string allow)
    {
        var response = Create(request, HttpStatusCode.MethodNotAllowed);
        response.Headers.Set("allow", allow);
        return response;
    }

    internal static string Body(HttpStatusCode status)
    {
        var title = status switch
        {
            HttpStatusCode.BadRequest => "Bad Request",
            HttpStatusCode.NotFound => "Not Found",
            HttpStatusCode.MethodNotAllowed => "Method Not Allowed",
            HttpStatusCode.RequestEntityTooLarge => "Content Too Large",
            _ => "Internal Server Error",
        };
        var code = ((int)status).ToString(CultureInfo.InvariantCulture);
        return $"{{\"type\":\"about:blank\",\"title\":\"{title}\",\"status\":{code}}}";
    }
}
