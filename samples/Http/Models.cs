using System.Text.Json.Serialization;

namespace HttpApp;

/// <summary>The body of POST /json.</summary>
public sealed record Payload(int A, string[] B);

/// <summary>The answer of POST /json.</summary>
public sealed record Summary(int Sum, int Count, string Joined);

/// <summary>What the cancellation route has seen.</summary>
public sealed record CancelState(int Started, int Completed, int TokenCancelledAtEnd);

/// <summary>JSON metadata (source generation only, DEC-11).</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(Payload))]
[JsonSerializable(typeof(Summary))]
[JsonSerializable(typeof(CancelState))]
public partial class HttpJson : JsonSerializerContext
{
}
