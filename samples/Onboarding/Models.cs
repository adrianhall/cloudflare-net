using System.Text.Json.Serialization;

namespace OnboardingApp;

/// <summary>What starts an onboarding. <c>FailFirst</c> makes the account step fail that many times (retries are exercised); <c>SleepMs</c> is the cool-off.</summary>
public sealed record OnboardingInput(string Name, int FailFirst = 0, int SleepMs = 100, int ApprovalTimeoutMs = 60000);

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
