namespace OnboardingApp;

/// <summary>
/// The onboarding workflow: an account step that is retried, a cool-off sleep, an approval event with a timeout, then two steps in parallel (<c>Task.WhenAll</c>).
/// Everything outside <c>step.DoAsync</c> is deterministic: the run is executed again after an eviction.
/// </summary>
[Workflow]
public partial class OnboardingWorkflow(Env env, ILogger<OnboardingWorkflow> logger) : Workflow<OnboardingInput, OnboardingResult>
{
    private static readonly Dictionary<string, int> s_attempts = [];
    private static readonly Dictionary<string, int> s_runs = [];

    /// <inheritdoc/>
    public override async Task<OnboardingResult> RunAsync(WorkflowEvent<OnboardingInput> evt, WorkflowStep step)
    {
        _ = env;
        var id = evt.InstanceId;
        var runs = s_runs[id] = s_runs.GetValueOrDefault(id) + 1;
        var input = evt.Payload;
        var retry = new StepConfig { Retries = new RetryPolicy(Limit: 4, Delay: TimeSpan.FromMilliseconds(50), Backoff: Backoff.Constant), Timeout = TimeSpan.FromSeconds(30) };

        var account = await step.DoAsync("create-account", retry, () =>
        {
            var attempt = s_attempts[id] = s_attempts.GetValueOrDefault(id) + 1;
            if (attempt <= input.FailFirst) throw new InvalidOperationException($"the account service failed (attempt {attempt})");
            logger.LogInformation("Account created for {Name} after {Attempts} attempt(s)", input.Name, attempt);
            logger.LogInformation("step-effect {Step} attempt {Attempt} instance {Instance}", "create-account", attempt, id);
            return Task.FromResult(new Account("acct-" + id, input.Name, attempt));
        });

#pragma warning disable CFW0002 // deliberate: a managed timer in flight while the run is parked is how WT-WF shows that the run then keeps the lock
        var timer = input.TimerMs > 0 ? Task.Delay(input.TimerMs) : Task.CompletedTask;
#pragma warning restore CFW0002
        if (input.Overlap is not null) await OverlapAsync(step, input);

        await step.SleepAsync("cool-off", TimeSpan.FromMilliseconds(input.SleepMs));
        await timer;

        var approval = await step.WaitForEventAsync<Approval>("await-approval", "approval", TimeSpan.FromMilliseconds(input.ApprovalTimeoutMs));
        if (!approval.Payload.Approved) throw new NonRetryableException("The onboarding of " + input.Name + " was rejected by " + approval.Payload.By);

        var welcome = step.DoAsync("welcome-email", () =>
        {
            logger.LogInformation("step-effect {Step} attempt {Attempt} instance {Instance}", "welcome-email", 1, id);
            return Task.FromResult("welcome:" + account.Name);
        });
        var provision = step.DoAsync("provision", () =>
        {
            logger.LogInformation("step-effect {Step} attempt {Attempt} instance {Instance}", "provision", 1, id);
            // PT-MEM: PadKb makes this step's stored output that many KiB (the 1 MiB step-output case of S9); the padding is cut off again below, outside the step.
            return Task.FromResult("provisioned:" + account.Id + (input.PadKb > 0 ? "~" + new string('x', input.PadKb * 1024) : string.Empty));
        });
        var notified = await Task.WhenAll(welcome, provision);
        if (input.PadKb > 0) notified[1] = notified[1].Split('~')[0];

        return new OnboardingResult(id, account.Id, approval.Payload.By, notified, account.Attempts, runs);
    }

    /// <summary>WT-WF only: other async work armed in the same synchronous stretch as a step call (a timer, a fetch), alone or with <c>Task.WhenAll</c>.</summary>
#pragma warning disable CFW0002 // deliberate: this is the overlap the quiescence rule has to see
    private static async Task OverlapAsync(WorkflowStep step, OnboardingInput input)
    {
        var delay = TimeSpan.FromMilliseconds(input.TimerMs);
        // The step outlasts the other work, so the run is really parked while that work is in flight.
        async Task<int> Slow()
        {
            await Task.Delay(delay + TimeSpan.FromMilliseconds(800));
            return 1;
        }

        switch (input.Overlap)
        {
            case "delay":
                var a = step.DoAsync("overlap", Slow);
                await Task.Delay(delay);
                await a;
                break;
            case "whenall-delay":
                await Task.WhenAll(step.DoAsync("overlap", Slow), Task.Delay(delay));
                break;
            case "fetch":
                var b = step.DoAsync("overlap", Slow);
                await Fetch.Default.FetchAsync(input.Upstream!);
                await b;
                break;
            case "whenall-sleep":
                await Task.WhenAll(step.DoAsync("overlap", () => Task.FromResult(1)), step.SleepAsync("overlap-sleep", TimeSpan.FromMilliseconds(1500)));
                break;
            case "whenall-fetch":
                await Task.WhenAll(step.DoAsync("overlap", Slow), Fetch.Default.FetchAsync(input.Upstream!).AsTask());
                break;
        }
    }
#pragma warning restore CFW0002
}
