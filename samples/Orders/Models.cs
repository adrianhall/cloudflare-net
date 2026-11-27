using System.Text.Json.Serialization;

namespace Orders;

/// <summary>An order. Money is stored as integer cents (DEC-35).</summary>
[D1Row]
public sealed partial record Order(long Id, string Customer, long AmountCents, string? Note, DateTimeOffset CreatedAt);

/// <summary>The body of a create request.</summary>
public sealed record NewOrder(string Customer, long AmountCents, string? Note, int? ShipWithinSeconds = null);

/// <summary>What the "order placed" queue message carries: the order, its customer and the customer's order sequence number (from the OrderCounter Durable Object).</summary>
public sealed record OrderPlaced(long OrderId, string Customer, long Sequence);

/// <summary>What starts the <see cref="OrderWorkflow"/>.</summary>
public sealed record OrderFlowInput(long OrderId, string Customer, long AmountCents, int ShipWithinSeconds);

/// <summary>What the workflow returns: the final status and, when it shipped, the carrier.</summary>
public sealed record OrderOutcome(long OrderId, string Status, string? Carrier);

/// <summary>The "shipped" event the workflow waits for.</summary>
public sealed record Shipped(string Carrier);

/// <summary>A row of <c>order_status</c>.</summary>
[D1Row]
public sealed partial record OrderStatusRow(long OrderId, string Status, string? Detail, DateTimeOffset UpdatedAt);

/// <summary>A row of <c>order_events</c>.</summary>
[D1Row]
public sealed partial record OrderEventRow(long Id, long OrderId, string Kind, string? Body, DateTimeOffset RecordedAt);

/// <summary>The answer of <c>GET /orders/{id}/status</c>: the status the workflow keeps, the workflow's own state and the recorded events.</summary>
public sealed record OrderStatusView(long OrderId, string Status, string? Detail, string WorkflowState, IReadOnlyList<string> Events);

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
[JsonSerializable(typeof(OrderPlaced))]
[JsonSerializable(typeof(OrderFlowInput))]
[JsonSerializable(typeof(OrderOutcome))]
[JsonSerializable(typeof(Shipped))]
[JsonSerializable(typeof(OrderStatusView))]
public partial class OrdersJson : JsonSerializerContext
{
}
