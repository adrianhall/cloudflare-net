using System.Text.Json.Serialization;

namespace OnboardingApp;

/// <summary>What starts an onboarding. <c>FailFirst</c> makes the account step fail that many times (retries are exercised); <c>SleepMs</c> is the cool-off. <c>TimerMs</c> starts a managed <c>Task.Delay</c> before the cool-off and awaits it after it (the isolate is not quiescent while the run waits, so the run keeps the lock). <c>Overlap</c> starts other async work in the SAME synchronous stretch as a step call (<c>delay</c>, <c>whenall-delay</c>, <c>fetch</c> or <c>whenall-fetch</c>, <c>whenall-sleep</c>: a step and a 1.5 s platform sleep awaited together, so the run is resumed by the step while the sleep is still outstanding; <c>TimerMs</c> is the delay, <c>Upstream</c> the URL to fetch): WT-WF shows the run keeps the lock.</summary>
public sealed record OnboardingInput(string Name, int FailFirst = 0, int SleepMs = 100, int ApprovalTimeoutMs = 60000, int TimerMs = 0, string? Overlap = null, string? Upstream = null, int PadKb = 0);

/// <summary>The approval event the workflow waits for.</summary>
public sealed record Approval(bool Approved, string By);

/// <summary>What the account step stores.</summary>
public sealed record Account(string Id, string Name, int Attempts);

/// <summary>The output of the workflow.</summary>
public sealed record OnboardingResult(string Instance, string AccountId, string ApprovedBy, string[] Notified, int Attempts, int Runs);

/// <summary>What a status request answers.</summary>
public sealed record OnboardingStatus(string State, OnboardingResult? Output, string? ErrorName, string? ErrorMessage);

/// <summary>The answer of creating an instance.</summary>
public sealed record Created(string Id);

/// <summary>JSON metadata (source generation only, DEC-11).</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(OnboardingInput))]
[JsonSerializable(typeof(OnboardingResult))]
[JsonSerializable(typeof(Approval))]
[JsonSerializable(typeof(Account))]
[JsonSerializable(typeof(OnboardingStatus))]
[JsonSerializable(typeof(Created))]
[JsonSerializable(typeof(string[]))]
public partial class OnboardingJson : JsonSerializerContext
{
}
