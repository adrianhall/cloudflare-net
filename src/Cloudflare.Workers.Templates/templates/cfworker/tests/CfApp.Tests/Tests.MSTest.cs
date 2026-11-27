using Cloudflare.Workers.Testing;
using CfApp.Worker;
//#if (durableObjects)
using Cloudflare.Workers.Generated;
//#endif
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace CfApp.Tests;

// The test kit's host bridge is process-wide: the tests run one at a time (MSTest's default).
[TestClass]
public class HelloTests
{
    [TestMethod]
    public async Task Hello_greets_by_name_with_the_greeting_of_the_environment()
    {
        using var host = Fixture.Create();
        var response = await host.InvokeAsync(TestRequest.Get("/hello/Ada"));
        Assert.AreEqual(200, response.Status);
        Assert.AreEqual("Hello, Ada!", response.Text);
    }

    [TestMethod]
    public async Task Hello_json_answers_json()
    {
        using var host = Fixture.Create();
        var response = await host.InvokeAsync(TestRequest.Get("/hello/Ada/json"));
        Assert.AreEqual("""{"message":"Hello, Ada!"}""", response.Text);
    }

    [TestMethod]
    public async Task An_unknown_route_is_404()
    {
        using var host = Fixture.Create();
        Assert.AreEqual(404, (await host.InvokeAsync(TestRequest.Get("/nothing"))).Status);
    }
//#if (durableObjects)

    [TestMethod]
    public async Task The_counter_counts_per_name()
    {
        using var host = Fixture.Create();
        var env = new Env(host.EnvHandle);
        var a = env.Counters.GetByName("a");
        Assert.AreEqual(1, await a.IncrementAsync());
        Assert.AreEqual(3, await a.IncrementAsync(2));
        Assert.AreEqual(0, await env.Counters.GetByName("b").Get());
    }
//#endif
//#if (workflow)

    [TestMethod]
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
        Assert.AreEqual(Cloudflare.Workers.Workflows.WorkflowState.Complete, status.State);
        Assert.AreEqual("sku-1:2", status.Output!.Reservation);
    }
//#endif
}
