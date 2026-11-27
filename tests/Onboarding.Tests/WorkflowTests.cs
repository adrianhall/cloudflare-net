using Cloudflare.Workers;
using Cloudflare.Workers.Testing;
using Cloudflare.Workers.Workflows;
using OnboardingApp;
using Xunit;

namespace Onboarding.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

internal sealed class App : IDisposable
{
    internal App()
    {
        Simulator = new WorkflowSimulator();
        Host = TestHost.Create<OnboardingApp.Env>(TestEnv.Create().WithWorkflow<OnboardingWorkflow>("ONBOARDING", Simulator));
        Env = new OnboardingApp.Env(Host.EnvHandle);
    }

    internal TestHost Host { get; }

    internal WorkflowSimulator Simulator { get; }

    internal OnboardingApp.Env Env { get; }

    internal async Task<WorkflowInstance<OnboardingResult>> StartAsync(string id, OnboardingInput? input = null) =>
        await Env.Onboarding.CreateAsync(input ?? new OnboardingInput("Ada", SleepMs: 1000), id);

    public void Dispose() => Host.Dispose();
}

/// <summary>UT-WF-STEP (spec §14.2): the step API against the simulated runner.</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-WF-STEP")]
public class StepTests
{
    [Fact]
    public async Task A_run_goes_through_its_steps_waits_for_the_event_and_completes_with_the_stored_results()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-1");
        await app.Simulator.SettledAsync("wf-1");
        Assert.Equal(WorkflowState.Running, (await instance.StatusAsync()).State);
        Assert.Equal(["create-account", "cool-off", "await-approval"], app.Simulator.Steps("wf-1").Select(s => s.Name));
        await instance.SendEventAsync("approval", new Approval(true, "grace"));
        await app.Simulator.SettledAsync("wf-1");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Complete, status.State);
        var output = status.Output!;
        Assert.Equal(("wf-1", "acct-wf-1", "grace", 1, 1), (output.Instance, output.AccountId, output.ApprovedBy, output.Attempts, output.Runs));
        Assert.Equal(["welcome:Ada", "provisioned:acct-wf-1"], output.Notified);
        Assert.Equal(["create-account", "cool-off", "await-approval", "welcome-email", "provision"], app.Simulator.Steps("wf-1").Select(s => s.Name));
    }

    [Fact]
    public async Task A_failing_step_is_retried_with_the_configured_backoff_and_the_delays_are_recorded_not_waited()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-retry", new OnboardingInput("Ada", FailFirst: 3));
        await app.Simulator.SettledAsync("wf-retry");
        await instance.SendEventAsync("approval", new Approval(true, "ada"));
        await app.Simulator.SettledAsync("wf-retry");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Complete, status.State);
        Assert.Equal(4, status.Output!.Attempts);
        var step = app.Simulator.Steps("wf-retry").Single(s => s.Name == "create-account");
        Assert.Equal(4, step.Attempts);
        Assert.Equal([TimeSpan.FromMilliseconds(50), TimeSpan.FromMilliseconds(50), TimeSpan.FromMilliseconds(50)], step.Delays);
    }

    [Fact]
    public async Task A_step_that_runs_out_of_retries_errors_the_instance_with_the_original_message()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-fail", new OnboardingInput("Ada", FailFirst: 99));
        await app.Simulator.SettledAsync("wf-fail");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Errored, status.State);
        Assert.Contains("the account service failed (attempt 5)", status.ErrorMessage);
        Assert.Equal(5, app.Simulator.Steps("wf-fail")[0].Attempts);
    }

    [Fact]
    public async Task The_simulator_can_script_a_failure_and_a_result()
    {
        using var app = new App();
        app.Simulator.FailStep("create-account", 2, "scripted");
        var instance = await app.StartAsync("wf-script");
        await app.Simulator.SettledAsync("wf-script");
        Assert.Equal(3, app.Simulator.Steps("wf-script")[0].Attempts);

        app.Simulator.MockStepResult("create-account", "{\"id\":\"mock-1\",\"name\":\"Mocked\",\"attempts\":9}");
        var other = await app.StartAsync("wf-mock");
        await app.Simulator.SettledAsync("wf-mock");
        await other.SendEventAsync("approval", new Approval(true, "ada"));
        await app.Simulator.SettledAsync("wf-mock");
        Assert.Equal("mock-1", (await other.StatusAsync()).Output!.AccountId);
        Assert.Equal(9, (await other.StatusAsync()).Output!.Attempts);
        _ = instance;
    }

    [Fact]
    public async Task NonRetryableException_fails_the_step_at_once_and_its_message_reaches_the_status()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-nr");
        await app.Simulator.SettledAsync("wf-nr");
        await instance.SendEventAsync("approval", new Approval(false, "mallory"));
        await app.Simulator.SettledAsync("wf-nr");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Errored, status.State);
        Assert.Contains("rejected by mallory", status.ErrorMessage);
        Assert.Equal("NonRetryableException", status.ErrorName);
    }

    [Fact]
    public async Task A_sleep_advances_the_virtual_time_and_is_recorded()
    {
        using var app = new App();
        var before = app.Simulator.Now;
        await app.StartAsync("wf-sleep", new OnboardingInput("Ada", SleepMs: 90_000));
        await app.Simulator.SettledAsync("wf-sleep");
        Assert.Equal(before + TimeSpan.FromSeconds(90), app.Simulator.Now);
        Assert.Equal("sleep", app.Simulator.Steps("wf-sleep").Single(s => s.Name == "cool-off").Kind);
    }

    [Fact]
    public async Task An_event_that_does_not_arrive_in_time_is_a_typed_timeout_exception()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-timeout", new OnboardingInput("Ada", ApprovalTimeoutMs: 50));
        await Task.Delay(300);
        await app.Simulator.SettledAsync("wf-timeout");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Errored, status.State);
        Assert.Equal("WorkflowEventTimeoutException", status.ErrorName);
    }

    [Fact]
    public async Task A_forced_timeout_ends_the_wait_with_the_timeout_exception()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-forced");
        await app.Simulator.SettledAsync("wf-forced");
        await app.Simulator.ForceEventTimeoutAsync("wf-forced");
        await Task.Delay(50);
        Assert.Equal("WorkflowEventTimeoutException", (await instance.StatusAsync()).ErrorName);
    }

    [Fact]
    public async Task An_event_sent_before_the_wait_is_delivered_when_the_wait_starts()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-early", new OnboardingInput("Ada", FailFirst: 0));
        await instance.SendEventAsync("approval", new Approval(true, "early"));
        await app.Simulator.SettledAsync("wf-early");
        Assert.Equal("early", (await instance.StatusAsync()).Output!.ApprovedBy);
    }

    [Fact]
    public async Task After_an_eviction_the_run_starts_again_and_finished_steps_return_their_stored_results_without_running_their_bodies()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-replay", new OnboardingInput("Ada", FailFirst: 1));
        await app.Simulator.SettledAsync("wf-replay");
        Assert.Equal(1, app.Simulator.Runs("wf-replay"));
        await app.Simulator.EvictAsync("wf-replay");
        Assert.Equal(2, app.Simulator.Runs("wf-replay"));
        var steps = app.Simulator.Steps("wf-replay");
        Assert.Equal(2, steps.Single(s => s.Name == "create-account").Attempts); // the failing first attempt and the success: the body did not run again
        Assert.Equal(1, steps.Single(s => s.Name == "create-account").Replays);
        Assert.Equal(1, steps.Single(s => s.Name == "cool-off").Replays);
        await instance.SendEventAsync("approval", new Approval(true, "ada"));
        await app.Simulator.SettledAsync("wf-replay");
        var status = await instance.StatusAsync();
        Assert.Equal(WorkflowState.Complete, status.State);
        Assert.Equal(2, status.Output!.Runs);
        Assert.Equal(2, status.Output.Attempts);
    }

    [Fact]
    public async Task Terminate_and_restart_change_the_instance()
    {
        using var app = new App();
        var instance = await app.StartAsync("wf-term");
        await app.Simulator.SettledAsync("wf-term");
        await instance.TerminateAsync();
        Assert.Equal(WorkflowState.Terminated, (await instance.StatusAsync()).State);
        await instance.RestartAsync();
        await app.Simulator.SettledAsync("wf-term");
        Assert.Equal(WorkflowState.Running, (await instance.StatusAsync()).State);
        Assert.Equal(["create-account", "cool-off", "await-approval"], app.Simulator.Steps("wf-term").Select(s => s.Name));
    }
}

/// <summary>UT-WF-CLIENT: the typed client on the fake binding.</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-WF-CLIENT")]
public class ClientTests
{
    [Fact]
    public async Task Create_get_batch_and_status_work_and_a_duplicate_id_is_refused()
    {
        using var app = new App();
        var created = await app.Env.Onboarding.CreateAsync(new OnboardingInput("Ada"), "c-1");
        Assert.Equal("c-1", created.Id);
        Assert.Equal("c-1", (await app.Env.Onboarding.GetAsync("c-1")).Id);
        var batch = await app.Env.Onboarding.CreateBatchAsync([new WorkflowCreateOptions<OnboardingInput>(new OnboardingInput("A"), "b-1"), new WorkflowCreateOptions<OnboardingInput>(new OnboardingInput("B"))]);
        Assert.Equal(2, batch.Count);
        Assert.Equal("b-1", batch[0].Id);
        Assert.NotEqual(batch[0].Id, batch[1].Id);
        var generated = await app.Env.Onboarding.CreateAsync(new OnboardingInput("Gen"));
        Assert.StartsWith("wf-", generated.Id);
        var duplicate = await Assert.ThrowsAsync<WorkflowException>(async () => await app.Env.Onboarding.CreateAsync(new OnboardingInput("Dup"), "c-1"));
        Assert.Contains("already exists", duplicate.Message);
        var missing = await Assert.ThrowsAsync<WorkflowException>(async () => await app.Env.Onboarding.GetAsync("nope"));
        Assert.Contains("does not exist", missing.Message);
        Assert.Equal(WorkflowState.Running, (await created.StatusAsync()).State);
    }

    [Fact]
    public async Task Pause_and_resume_are_accepted()
    {
        using var app = new App();
        var instance = await app.Env.Onboarding.CreateAsync(new OnboardingInput("Ada"), "p-1");
        await instance.PauseAsync();
        await instance.ResumeAsync();
        Assert.Equal(WorkflowState.Running, (await instance.StatusAsync()).State);
    }
}
