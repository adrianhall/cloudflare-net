using System.Text;
using Cloudflare.Workers.Http;

namespace Cloudflare.Workers.Internal;

/// <summary>A request decoded from an HTTP request frame.</summary>
internal sealed class FrameWorkerRequest : WorkerRequest
{
    private readonly HttpRequestFrame _frame;
    private readonly string _path;
    private readonly string _rawQuery;
    private Uri? _url;
    private QueryCollection? _query;

    internal FrameWorkerRequest(HttpRequestFrame frame)
    {
        _frame = frame;
        (_path, _rawQuery) = SplitUrl(frame.Url);
    }

    public override string Method => _frame.Method;

    public override Uri Url => _url ??= new Uri(_frame.Url);

    public override string Path => _path;

    public override QueryCollection Query => _query ??= QueryCollection.Parse(_rawQuery);

    public override HeadersCollection Headers => _frame.Headers;

    public override ValueTask<string> ReadAsStringAsync() => new(Encoding.UTF8.GetString(_frame.Body));

    public override ValueTask<byte[]> ReadAsBytesAsync() => new(_frame.Body);

    /// <summary>Splits <c>scheme://authority/path?query#fragment</c> into the raw path and query without parsing a <see cref="Uri"/>.</summary>
    internal static (string Path, string Query) SplitUrl(string url)
    {
        var start = url.IndexOf("://", StringComparison.Ordinal);
        start = start < 0 ? 0 : url.IndexOf('/', start + 3);
        if (start < 0) return ("/", string.Empty);
        var end = url.IndexOfAny(['?', '#'], start);
        var path = end < 0 ? url[start..] : url[start..end];
        var query = string.Empty;
        if (end >= 0 && url[end] == '?')
        {
            var hash = url.IndexOf('#', end);
            query = hash < 0 ? url[end..] : url[end..hash];
        }

        return (path.Length == 0 ? "/" : path, query);
    }
}
