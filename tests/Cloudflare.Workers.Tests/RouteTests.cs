using Cloudflare.Workers.Internal;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Trait("Suite", "UT-HTTP-ROUTE")]
public class RouteTests
{
    private const string Origin = "https://example.test";

    [Theory]
    [InlineData("/", "root")]
    [InlineData("/hello/Ada", "hello Ada")]
    [InlineData("/HELLO/Ada", "hello Ada")]
    [InlineData("/hello/Ada/", "hello Ada")]
    [InlineData("/hello/special", "special")]
    [InlineData("/hello/A%20da", "hello A da")]
    [InlineData("/int/41", "int 42")]
    [InlineData("/int/-5", "int -4")]
    [InlineData("/long/9007199254740993", "long 9007199254740994")]
    [InlineData("/guid/0f8fad5b-d9cb-469f-a165-70867728950e", "guid 0f8fad5bd9cb469fa16570867728950e")]
    [InlineData("/bool/true", "bool False")]
    [InlineData("/alpha/Hello", "alpha Hello")]
    [InlineData("/len/abc", "len abc")]
    [InlineData("/opt", "opt none")]
    [InlineData("/opt/7", "opt 7")]
    [InlineData("/files", "files []")]
    [InlineData("/files/a/b/c.txt", "files [a/b/c.txt]")]
    public async Task Matching_routes_bind_values(string path, string expected)
    {
        var reply = await Harness.SendAsync("GET", Origin + path);
        Assert.Equal(200, reply.Status);
        Assert.Equal(expected, reply.Body);
    }

    [Theory]
    [InlineData("/int/abc")]
    [InlineData("/int/99999999999")]
    [InlineData("/long/x")]
    [InlineData("/guid/not-a-guid")]
    [InlineData("/bool/maybe")]
    [InlineData("/alpha/abc1")]
    [InlineData("/len/a")]
    [InlineData("/len/abcde")]
    [InlineData("/opt/x")]
    [InlineData("/opt/1/2")]
    [InlineData("/hello")]
    [InlineData("/hello/a/b")]
    [InlineData("/nothing/here")]
    public async Task Constraint_failures_and_unknown_paths_are_404(string path)
    {
        var reply = await Harness.SendAsync("GET", Origin + path);
        Assert.Equal(404, reply.Status);
        Assert.Equal("application/problem+json", reply.Headers["content-type"]);
        Assert.Contains("\"status\":404", reply.Body);
    }

    [Fact]
    public async Task Literal_beats_parameter_whatever_the_declaration_order()
    {
        Assert.Equal("special", (await Harness.SendAsync("GET", Origin + "/hello/special")).Body);
        Assert.Equal("hello other", (await Harness.SendAsync("GET", Origin + "/hello/other")).Body);
    }

    [Fact]
    public async Task Wrong_method_is_405_with_a_sorted_allow_header()
    {
        var reply = await Harness.SendAsync("PATCH", Origin + "/hello/Ada");
        Assert.Equal(405, reply.Status);
        Assert.Equal("GET, POST", reply.Headers["allow"]);
        Assert.Equal("DELETE, PUT", (await Harness.SendAsync("GET", Origin + "/multi")).Headers["allow"]);
    }

    [Fact]
    public async Task A_path_that_exists_for_another_method_does_not_hide_the_right_one()
    {
        Assert.Equal("posted Ada", (await Harness.SendAsync("POST", Origin + "/hello/Ada")).Body);
        Assert.Equal("special", (await Harness.SendAsync("GET", Origin + "/hello/special")).Body);
        Assert.Equal("posted special", (await Harness.SendAsync("POST", Origin + "/hello/special")).Body);
    }

    [Fact]
    public async Task One_handler_can_serve_several_methods_and_the_method_is_case_insensitive()
    {
        Assert.Equal("multi PUT", (await Harness.SendAsync("PUT", Origin + "/multi")).Body);
        Assert.Equal("multi DELETE", (await Harness.SendAsync("DELETE", Origin + "/multi")).Body);
        Assert.Equal("root", (await Harness.SendAsync("get", Origin + "/")).Body);
    }

    [Fact]
    public void Route_encodes_the_async_bit()
    {
        Assert.Equal(0, Entry.Route("GET", "/hello/Ada") & 1);
        Assert.Equal(1, Entry.Route("POST", "/echo") & 1);
        Assert.Equal(Entry.RouteNotFound, Entry.Route("GET", "/missing"));
        Assert.Equal(Entry.RouteMethodNotAllowed, Entry.Route("POST", "/"));
    }

    [Fact]
    public async Task Sync_and_async_handlers_and_their_return_shapes_work()
    {
        Assert.Equal("echo hi", (await Harness.SendAsync("POST", Origin + "/echo", "hi")).Body);
        Assert.Equal(204, (await Harness.SendAsync("DELETE", Origin + "/gone")).Status);
        Assert.Equal(204, (await Harness.SendAsync("DELETE", Origin + "/gone-async")).Status);
        Assert.Equal("vt", (await Harness.SendAsync("GET", Origin + "/vt")).Body);
    }

    [Fact]
    public async Task Context_cancellation_token_query_and_constructor_variants_bind()
    {
        Assert.Equal("ctx True True True", (await Harness.SendAsync("GET", Origin + "/ctx")).Body);
        Assert.Equal("q 1|2,3", (await Harness.SendAsync("GET", Origin + "/q?a=1&b=2&b=3")).Body);
        Assert.Equal("ctor True", (await Harness.SendAsync("GET", Origin + "/ctor")).Body);
        Assert.Equal("static 5", (await Harness.SendAsync("GET", Origin + "/static/5")).Body);
    }

    [Fact]
    public async Task A_new_handler_instance_is_created_per_call()
    {
        var before = TestHandlers.Constructed;
        await Harness.SendAsync("GET", Origin + "/hello/a");
        await Harness.SendAsync("GET", Origin + "/hello/b");
        Assert.Equal(before + 2, TestHandlers.Constructed);
    }

    [Fact]
    public async Task Unhandled_exceptions_become_500_problem_json_without_details()
    {
        foreach (var path in new[] { "/boom", "/boom-async" })
        {
            var reply = await Harness.SendAsync("GET", Origin + path);
            Assert.Equal(500, reply.Status);
            Assert.Equal("application/problem+json", reply.Headers["content-type"]);
            Assert.DoesNotContain("secret", reply.Body);
            Assert.Contains("\"status\":500", reply.Body);
        }
    }

    [Fact]
    public async Task A_malformed_request_frame_is_a_500_not_a_crash()
    {
        var response = Entry.HandleFetch(0, 1, 2, [1, 2, 3]);
        Assert.Equal(500, FrameCodec.DecodeResponse(response).Status);
        var asyncResponse = Entry.TakeResult(await Entry.HandleFetchAsync(1, 1, 2, [9], null));
        Assert.Equal(500, FrameCodec.DecodeResponse(asyncResponse).Status);
    }

    [Fact]
    public void Results_are_pulled_once()
    {
        var id = ResultStore.Put([1]);
        Assert.Equal([1], Entry.TakeResult(id));
        Assert.Throws<InvalidOperationException>(() => Entry.TakeResult(id));
    }
}
