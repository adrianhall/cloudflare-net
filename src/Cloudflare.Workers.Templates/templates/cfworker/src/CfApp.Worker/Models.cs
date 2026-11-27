using System.Text.Json.Serialization;

namespace CfApp.Worker;

/// <summary>The answer of GET /hello/{name}/json.</summary>
public sealed record Hello(string Message);
//#if (workflow)

/// <summary>What starts the fulfilment workflow.</summary>
public sealed record OrderInput(string Sku, int Quantity);

/// <summary>What the fulfilment workflow returns.</summary>
public sealed record OrderResult(string Instance, string Reservation);
//#endif

/// <summary>JSON metadata. Serialization is source-generated only (no reflection), so every type that crosses a boundary is listed here (CFW0006).</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(Hello))]
//#if (workflow)
[JsonSerializable(typeof(OrderInput))]
[JsonSerializable(typeof(OrderResult))]
//#endif
public partial class AppJson : JsonSerializerContext;
