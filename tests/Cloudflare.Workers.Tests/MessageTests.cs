using System.Net;
using System.Text;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Trait("Suite", "UT-HTTP-MSG")]
public class MessageTests
{
    [Fact]
    public void Headers_are_case_insensitive_and_keep_repeated_names_in_order()
    {
        var headers = new HeadersCollection();
        headers.Add("Set-Cookie", "a=1");
        headers.Add("set-cookie", "b=2");
        headers.Add("X-One", "1");
        Assert.Equal("a=1", headers["SET-COOKIE"]);
        Assert.Equal(["a=1", "b=2"], headers.GetValues("Set-Cookie"));
        Assert.True(headers.Contains("x-one"));
        Assert.Null(headers["missing"]);
        Assert.Empty(headers.GetValues("missing"));
        Assert.Equal(3, headers.Count);
    }

    [Fact]
    public void Set_replaces_every_value_and_remove_reports()
    {
        var headers = new HeadersCollection();
        headers.Add("A", "1");
        headers.Add("a", "2");
        headers.Set("A", "3");
        Assert.Equal(["3"], headers.GetValues("a"));
        Assert.True(headers.Remove("a"));
        Assert.False(headers.Remove("a"));
        headers["B"] = "x";
        headers["B"] = null;
        Assert.False(headers.Contains("b"));
    }

    [Fact]
    public void Header_values_cannot_inject_lines()
    {
        var headers = new HeadersCollection();
        headers.Add("x", "a\r\nInjected: yes\nmore");
        Assert.Equal("a Injected: yes more", headers["x"]);
    }

    [Theory]
    [InlineData("a=1&b=2", "a", "1")]
    [InlineData("?a=1", "a", "1")]
    [InlineData("name=Ada%20Lovelace", "name", "Ada Lovelace")]
    [InlineData("name=a+b", "name", "a b")]
    [InlineData("flag", "flag", "")]
    [InlineData("q=%C3%A9", "q", "é")]
    public void Query_parsing_decodes(string raw, string name, string expected) => Assert.Equal(expected, QueryCollection.Parse(raw)[name]);

    [Fact]
    public void Query_keeps_repeated_names_and_is_case_sensitive()
    {
        var query = QueryCollection.Parse("a=1&a=2&A=3&&=x");
        Assert.Equal(["1", "2"], query.GetValues("a"));
        Assert.Equal("3", query["A"]);
        Assert.Null(query["missing"]);
        Assert.Empty(QueryCollection.Parse(null));
    }

    [Theory]
    [InlineData("https://h.test/a/b?x=1#frag", "/a/b", "?x=1")]
    [InlineData("https://h.test", "/", "")]
    [InlineData("https://h.test/?x", "/", "?x")]
    [InlineData("http://h.test:8080/p%20q", "/p%20q", "")]
    public void Url_splitting_keeps_the_raw_path(string url, string path, string query) =>
        Assert.Equal((path, query), FrameWorkerRequest.SplitUrl(url));

    [Fact]
    public void Response_write_helpers_set_body_and_content_type()
    {
        var request = new FrameWorkerRequest(new HttpRequestFrame("GET", "https://h.test/", new HeadersCollection(), []));
        var response = request.CreateResponse(HttpStatusCode.Created);
        response.WriteString("héllo");
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        Assert.Equal("text/plain; charset=utf-8", response.Headers["content-type"]);
        Assert.Equal("héllo", Encoding.UTF8.GetString(response.Body));
        response.WriteBytes([1, 2, 3], "application/x-test");
        Assert.Equal([1, 2, 3], response.Body);
        Assert.Equal("application/x-test", response.Headers["content-type"]);
        response.Redirect("/next", permanent: true);
        Assert.Equal(HttpStatusCode.PermanentRedirect, response.StatusCode);
        Assert.Equal("/next", response.Headers["location"]);
    }

    [Fact]
    public async Task Request_exposes_method_url_path_query_headers_and_body()
    {
        var headers = new HeadersCollection();
        headers.Add("Content-Type", "text/plain");
        var request = new FrameWorkerRequest(new HttpRequestFrame("POST", "https://h.test/a/b?x=1", headers, Encoding.UTF8.GetBytes("ü")));
        Assert.Equal("POST", request.Method);
        Assert.Equal("/a/b", request.Path);
        Assert.Equal("1", request.Query["x"]);
        Assert.Equal("h.test", request.Url.Host);
        Assert.Equal("text/plain", request.Headers["content-type"]);
        Assert.Equal("ü", await request.ReadAsStringAsync());
        Assert.Equal(Encoding.UTF8.GetBytes("ü"), await request.ReadAsBytesAsync());
    }

    [Fact]
    public void Context_is_cancelled_when_the_invocation_ends()
    {
        var request = new FrameWorkerRequest(new HttpRequestFrame("GET", "https://h.test/", new HeadersCollection(), []));
        var context = new WorkerContext(new HostWorkerEnv(5), request, 6);
        Assert.True(context.IsHttp);
        Assert.Equal(5, context.EnvBase.Handle);
        Assert.False(context.CancellationToken.IsCancellationRequested);
        context.End();
        Assert.True(context.CancellationToken.IsCancellationRequested);
    }
}
