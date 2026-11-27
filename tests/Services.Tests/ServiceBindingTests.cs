using Cloudflare.Workers.Http;
using Cloudflare.Workers.Testing;
using ServicesApp;
using Xunit;

namespace Services.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

/// <summary>UT-SVC (US-ENV-08, fetch only): the Services sample's service binding against the test kit's <see cref="ServiceFake"/>.</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-SVC")]
public class ServiceBindingTests
{
    private static TestResponse Answer(int status, string text, params (string Name, string Value)[] headers)
    {
        var collection = new HeadersCollection();
        collection.Add("content-type", "text/plain");
        foreach (var (name, value) in headers) collection.Add(name, value);
        return new TestResponse(status, collection, System.Text.Encoding.UTF8.GetBytes(text));
    }

    [Fact]
    public async Task A_url_call_reaches_the_service_with_method_and_url_and_the_answer_is_readable()
    {
        var fake = new ServiceFake(_ => Task.FromResult(Answer(200, "Hello, Ada!", ("x-served-by", "fake"))));
        using var host = TestHost.Create<Env>(TestEnv.Create().WithService("SELF", fake));
        var response = await host.InvokeAsync(TestRequest.Get("/relay/hello/Ada"));
        Assert.Equal(200, response.Status);
        Assert.Equal("relayed: Hello, Ada!", response.Text);
        Assert.Equal("200", response.Headers["x-upstream-status"]);
        Assert.Equal("fake", response.Headers["x-upstream-served-by"]);
        var seen = Assert.Single(fake.Requests);
        Assert.Equal(("GET", "https://self.internal/hello/Ada"), (seen.Method, seen.Url));
    }

    [Fact]
    public async Task Method_headers_and_body_are_passed_on()
    {
        var fake = new ServiceFake(r => Task.FromResult(Answer(200, (r.Body ?? "").ToUpperInvariant(), ("x-trace", r.Headers?["x-trace"] ?? ""))));
        using var host = TestHost.Create<Env>(TestEnv.Create().WithService("SELF", fake));
        var response = await host.InvokeAsync(new TestRequest("POST", "/relay/echo", "hello service"));
        Assert.Equal("HELLO SERVICE", response.Text);
        Assert.Equal("relay-1", response.Headers["x-trace"]);
        var seen = Assert.Single(fake.Requests);
        Assert.Equal("POST", seen.Method);
        Assert.Equal("hello service", seen.Body);
        Assert.Equal("relay-1", seen.Headers!["x-trace"]);
    }

    [Fact]
    public async Task A_non_200_answer_is_the_answer_not_an_exception()
    {
        using var host = TestHost.Create<Env>(TestEnv.Create().WithService("SELF", ServiceFake.Respond(418, "short and stout")));
        var response = await host.InvokeAsync(TestRequest.Get("/relay/teapot"));
        Assert.Equal(418, response.Status);
        Assert.Equal("short and stout", response.Text);
    }

    [Fact]
    public async Task The_WorkerRequest_overload_forwards_a_request_and_returns_the_answer_as_it_is()
    {
        var fake = new ServiceFake(_ => Task.FromResult(Answer(200, "Hello, Grace!")));
        using var host = TestHost.Create<Env>(TestEnv.Create().WithService("SELF", fake));
        var response = await host.InvokeAsync(TestRequest.Get("/proxy/hello/Grace"));
        Assert.Equal("Hello, Grace!", response.Text);
        Assert.Equal("https://self.internal/hello/Grace", Assert.Single(fake.Requests).Url);
    }

    [Fact]
    public async Task A_service_that_is_not_bound_in_the_test_environment_is_a_500_and_the_log_names_the_binding()
    {
        using var host = TestHost.Create<Env>(TestEnv.Create());
        var response = await host.InvokeAsync(TestRequest.Get("/relay/hello/Ada"));
        Assert.Equal(500, response.Status);
        Assert.Contains(host.Logs, l => l.Json.Contains("SELF"));
    }

    [Fact]
    public async Task A_fake_can_forward_to_the_test_host_of_a_second_Worker()
    {
        using var target = TestHost.Create<Env>(TestEnv.Create());
        using var caller = TestHost.Create<Env>(TestEnv.Create().WithService("SELF", ServiceFake.To(target)));
        var response = await caller.InvokeAsync(TestRequest.Get("/relay/hello/Ada"));
        Assert.Equal("relayed: Hello, Ada!", response.Text);
        Assert.Equal("services", response.Headers["x-upstream-served-by"]);
    }
}
