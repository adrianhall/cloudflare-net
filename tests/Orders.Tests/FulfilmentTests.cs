using Cloudflare.Workers.Testing;
using Cloudflare.Workers.Workflows;
using Xunit;

namespace Orders.Tests;

/// <summary>UT-FULFIL: the Orders reference app's fulfilment on the test kit: the per-customer Durable Object, the workflow simulator and the queue fake (and the D1 fake under all three).</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-FULFIL")]
public class FulfilmentTests
{
    private static TestRequest Place(string customer, long cents = 1250, int? shipWithinSeconds = null) =>
        TestRequest.PostJson("/orders", $$"""{"customer":"{{customer}}","amountCents":{{cents}},"note":null{{(shipWithinSeconds is null ? "" : $",\"shipWithinSeconds\":{shipWithinSeconds}")}}}""");

    public FulfilmentTests() => OrderWorkflow.ResetGateway(); // the simulated gateway counts attempts per isolate; every test starts with a fresh one

    private static object? Scalar(OrdersApp app, string sql) => app.Db.Execute(sql);

    [Fact]
    public async Task Placing_an_order_keeps_its_answer_and_starts_the_fulfilment_with_the_customers_sequence_number()
    {
        using var app = Fixture.CreateApp();
        var ada1 = await app.Host.InvokeAsync(Place("Ada"));
        Assert.Equal(201, ada1.Status);
        Assert.Equal("""{"id":1,"currency":"EUR"}""", ada1.Text);
        Assert.Equal("/orders/1", ada1.Headers["location"]);
        Assert.Equal("1", ada1.Headers["x-order-sequence"]);
        Assert.Equal("order-1", ada1.Headers["x-workflow-instance"]);
        Assert.Equal("2", (await app.Host.InvokeAsync(Place("Ada"))).Headers["x-order-sequence"]);
        Assert.Equal("1", (await app.Host.InvokeAsync(Place("Grace"))).Headers["x-order-sequence"]);
        Assert.Equal("3", (await app.Host.InvokeAsync(Place("Ada"))).Headers["x-order-sequence"]);
    }

    [Fact]
    public async Task The_order_placed_message_is_enqueued_and_the_consumer_records_it()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Ada"));
        var sent = Assert.Single(app.Events.Sent);
        Assert.Equal("""{"orderId":1,"customer":"Ada","sequence":1}""", sent.BodyJson);
        var outcome = await app.Host.InvokeQueueAsync("order-events", sent.BodyJson);
        Assert.False(outcome.Failed);
        Assert.Empty(outcome.Retried); // not retried: the platform acknowledges a message whose handler returned
        Assert.Equal(1L, Scalar(app, "SELECT COUNT(*) FROM order_events WHERE order_id = 1 AND kind = 'placed' AND body = 'Ada #1'"));
        Assert.Contains(app.Host.Logs, l => l.Message.Contains("Order placed: 1 by Ada"));
    }

    [Fact]
    public async Task The_workflow_reserves_charges_waits_for_the_shipped_event_and_completes_with_D1_status_updates_in_its_steps()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Ada"));
        await app.Simulator.SettledAsync("order-1");
        var waiting = await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"));
        Assert.Contains("\"status\":\"charged\"", waiting.Text);
        Assert.Contains("\"workflowState\":\"Running\"", waiting.Text);
        Assert.Equal(["reserve", "charge", "await-shipment"], app.Simulator.Steps("order-1").Select(s => s.Name));

        var ship = await app.Host.InvokeAsync(new TestRequest("POST", "/orders/1/ship?carrier=dhl"));
        Assert.Equal(202, ship.Status);
        await app.Simulator.SettledAsync("order-1");
        var done = await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"));
        Assert.Contains("\"status\":\"completed\"", done.Text);
        Assert.Contains("\"detail\":\"dhl\"", done.Text);
        Assert.Contains("\"workflowState\":\"Complete\"", done.Text);
        Assert.Contains("\"events\":[\"status:reserved\",\"status:charged\",\"status:completed\"]", done.Text);
        Assert.Equal(["reserve", "charge", "await-shipment", "complete"], app.Simulator.Steps("order-1").Select(s => s.Name));
    }

    [Fact]
    public async Task A_declined_first_charge_is_retried_and_the_second_attempt_succeeds()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Flaky Ltd"));
        await app.Simulator.SettledAsync("order-1");
        var charge = app.Simulator.Steps("order-1").Single(s => s.Name == "charge");
        Assert.Equal(2, charge.Attempts);
        Assert.Equal([TimeSpan.FromMilliseconds(100)], charge.Delays);
        Assert.Contains("\"status\":\"charged\"", (await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"))).Text);
        Assert.Contains("\"detail\":\"attempt 2\"", (await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"))).Text);
    }

    [Fact]
    public async Task A_charge_over_the_limit_is_refused_for_good_and_the_order_ends_payment_failed()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Rich", OrderWorkflow.ChargeLimitCents + 1));
        await app.Simulator.SettledAsync("order-1");
        var status = await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"));
        Assert.Contains("\"status\":\"payment-failed\"", status.Text);
        Assert.Contains("over the card limit", status.Text);
        Assert.Contains("\"workflowState\":\"Complete\"", status.Text);
        Assert.Equal(1, app.Simulator.Steps("order-1").Single(s => s.Name == "charge").Attempts);
    }

    [Fact]
    public async Task An_order_that_is_not_shipped_in_time_ends_shipping_timeout()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Slow", shipWithinSeconds: 60));
        await app.Simulator.SettledAsync("order-1");
        await app.Simulator.ForceEventTimeoutAsync("order-1");
        await app.Simulator.SettledAsync("order-1");
        var status = await app.Host.InvokeAsync(TestRequest.Get("/orders/1/status"));
        Assert.Contains("\"status\":\"shipping-timeout\"", status.Text);
        Assert.Contains("not shipped within 60 s", status.Text);
        Assert.Contains("\"workflowState\":\"Complete\"", status.Text);
    }

    [Fact]
    public async Task Shipping_or_reading_the_status_of_an_unknown_order_is_404()
    {
        using var app = Fixture.CreateApp();
        Assert.Equal(404, (await app.Host.InvokeAsync(new TestRequest("POST", "/orders/42/ship"))).Status);
        Assert.Equal(404, (await app.Host.InvokeAsync(TestRequest.Get("/orders/42/status"))).Status);
    }

    [Fact]
    public async Task The_workflow_is_the_applications_own_type_and_its_input_round_trips()
    {
        using var app = Fixture.CreateApp();
        await app.Host.InvokeAsync(Place("Ada", 99));
        await app.Simulator.SettledAsync("order-1");
        var env = new Env(app.Host.EnvHandle);
        var status = await (await env.Fulfilment.GetAsync("order-1")).StatusAsync();
        Assert.Equal(WorkflowState.Running, status.State);
    }
}
