using System.Text.Json.Serialization;

namespace Orders;

/// <summary>An order. Money is stored as integer cents (DEC-35).</summary>
[D1Row]
public sealed partial record Order(long Id, string Customer, long AmountCents, string? Note, DateTimeOffset CreatedAt);

/// <summary>The body of a create request.</summary>
public sealed record NewOrder(string Customer, long AmountCents, string? Note);

/// <summary>The answer to a create request.</summary>
public sealed record Created(long Id, string Currency);

/// <summary>Result of the bulk endpoint.</summary>
public sealed record BulkResult(int Created);

/// <summary>What the large-result diagnostics route saw in a 40-row result with blobs, nulls and mixed numbers.</summary>
public sealed record LargeSummary(int Rows, int NullMaybe, long SumMaybe, int Blobs, string FirstBlobHex, int NullBlobs, int IntegerKinds, int RealKinds, long BigMax);

/// <summary>The problem body of a rejected request.</summary>
public sealed record Problem(string Title, int Status, string? Detail = null);

/// <summary>JSON metadata (source generation only, DEC-11). The generator that completes this partial class cannot see Cloudflare.Workers.Generators' output, so the context is declared here.</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(Order))]
[JsonSerializable(typeof(List<Order>))]
[JsonSerializable(typeof(NewOrder))]
[JsonSerializable(typeof(List<NewOrder>))]
[JsonSerializable(typeof(Created))]
[JsonSerializable(typeof(BulkResult))]
[JsonSerializable(typeof(Problem))]
[JsonSerializable(typeof(LargeSummary))]
public partial class OrdersJson : JsonSerializerContext
{
}
