using Cloudflare.Workers.Testing;
using CfApp.Worker;
//#if (durableObjects)
using Cloudflare.Workers.Generated;
//#endif
using Xunit;

namespace CfApp.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

[Collection("host-bridge")]
public class HelloTests
{
    [Fact]
    public async Task Hello_greets_by_name_with_the_greeting_of_the_environment()
    {
        using var host = Fixture.Create();
        var response = await host.InvokeAsync(TestRequest.Get("/hello/Ada"));
        Assert.Equal(200, response.Status);
        Assert.Equal("Hello, Ada!", response.Text);
    }

    [Fact]
    public async Task Hello_json_answers_json()
    {
        using var host = Fixture.Create();
        var response = await host.InvokeAsync(TestRequest.Get("/hello/Ada/json"));
        Assert.Equal("""{"message":"Hello, Ada!"}""", response.Text);
    }

    [Fact]
    public async Task An_unknown_route_is_404()
    {
        using var host = Fixture.Create();
        Assert.Equal(404, (await host.InvokeAsync(TestRequest.Get("/nothing"))).Status);
    }
//#if (durableObjects)

    [Fact]
    public async Task The_counter_counts_per_name()
    {
        using var host = Fixture.Create();
        var env = new Env(host.EnvHandle);
        var a = env.Counters.GetByName("a");
        Assert.Equal(1, await a.IncrementAsync());
        Assert.Equal(3, await a.IncrementAsync(2));
        Assert.Equal(0, await env.Counters.GetByName("b").Get());
    }
//#endif
//#if (workflow)

    [Fact]
    public async Task The_workflow_runs_its_steps_to_completion()
    {
        var simulator = new WorkflowSimulator();
        using var host = TestHost.Create<Env>(TestEnv.Create().WithWorkflow<CfApp.Worker.Workflows.OrderWorkflow>("FULFILMENT", simulator)
//#if (d1)
            .WithD1("DB", new D1Fake())
//#endif
//#if (durableObjects)
            .WithDurableObject<CfApp.Worker.DurableObjects.Counter>("COUNTERS")
//#endif
            );
        var env = new Env(host.EnvHandle);
        var instance = await env.Fulfilment.CreateAsync(new OrderInput("sku-1", 2), "order-1");
        await simulator.SettledAsync("order-1");
        var status = await instance.StatusAsync();
        Assert.Equal(Cloudflare.Workers.Workflows.WorkflowState.Complete, status.State);
        Assert.Equal("sku-1:2", status.Output!.Reservation);
    }
//#endif
}
