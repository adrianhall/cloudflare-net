using System.Text;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Tests;

/// <summary>Drives the entry points the way the host does: Route, then the sync or the async call.</summary>
internal static class Harness
{
    internal sealed record Reply(int Status, HeadersCollection Headers, string Body);

    internal static async Task<Reply> SendAsync(string method, string url, string? body = null, params (string Name, string Value)[] headers)
    {
        var (path, _) = FrameWorkerRequest.SplitUrl(url);
        var route = Entry.Route(method, path);
        var collection = new HeadersCollection();
        foreach (var (name, value) in headers) collection.Add(name, value);
        var frame = FrameCodec.EncodeRequest(method, url, collection, body is null ? [] : Encoding.UTF8.GetBytes(body));
        byte[] response;
        if (route >= 0 && (route & 1) == 1)
        {
            var id = await Entry.HandleFetchAsync(route, 1, 2, frame, null);
            response = Entry.TakeResult(id);
        }
        else
        {
            response = Entry.HandleFetch(route, 1, 2, frame);
        }

        var decoded = FrameCodec.DecodeResponse(response);
        return new Reply(decoded.Status, decoded.Headers, Encoding.UTF8.GetString(decoded.Body));
    }

    internal static Reply Send(string method, string url, string? body = null) => SendAsync(method, url, body).GetAwaiter().GetResult();
}
