using System.Runtime.InteropServices.JavaScript;
using System.Text.Json;
using System.Text.Json.Serialization;

/// <summary>A row of the D1 `orders` table (snake_case columns).</summary>
public record Order(int Id, string Customer, int TotalCents, string Status);

public record OrderSummary(int Count, long TotalCents, int Paid, string Largest);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.SnakeCaseLower)]
[JsonSerializable(typeof(Order[]))]
[JsonSerializable(typeof(OrderSummary))]
public partial class OrdersJson : JsonSerializerContext { }

/// <summary>Orders reference skeleton (S2 chunk B): STJ source-gen over rows from D1, plus two Workflow step bodies.</summary>
public static partial class Orders
{
    /// <summary>Deserialises the D1 rows (JSON array) and returns a JSON summary.</summary>
    [JSExport]
    public static string Summarize(string json)
    {
        Order[] rows = JsonSerializer.Deserialize(json, OrdersJson.Default.OrderArray) ?? [];
        long total = 0;
        int paid = 0;
        Order? largest = null;
        foreach (Order o in rows)
        {
            total += o.TotalCents;
            if (o.Status == "paid") paid++;
            if (largest is null || o.TotalCents > largest.TotalCents) largest = o;
        }
        return JsonSerializer.Serialize(new OrderSummary(rows.Length, total, paid, largest?.Customer ?? ""), OrdersJson.Default.OrderSummary);
    }

    /// <summary>Workflow step 1 (sync C#).</summary>
    [JSExport]
    public static string Validate(string orderId) => $"order {orderId} valid ({orderId.Length} chars)";

    /// <summary>Workflow step 2 (async C#: needs a .NET timer continuation).</summary>
    [JSExport]
    public static async Task<string> PriceAsync(string orderId, int delayMs)
    {
        await Task.Delay(delayMs);
        return $"order {orderId} priced at {1000 + orderId.Length * 37} cents";
    }
}
