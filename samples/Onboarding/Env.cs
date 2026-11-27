namespace OnboardingApp;

/// <summary>The environment of the Onboarding Worker: the binding of its workflow.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>The onboarding workflow.</summary>
    [WorkflowBinding]
    public partial WorkflowBinding<OnboardingWorkflow, OnboardingInput, OnboardingResult> Onboarding { get; }
}
