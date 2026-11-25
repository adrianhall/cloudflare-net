namespace Orders;

/// <summary>Pure handler logic: no JS interop, so it runs the same on the host (tests) and in browser-wasm.</summary>
public static class OrderHandler
{
    /// <summary>Greeting computed in C#; the Worker serves it at <c>GET /</c>.</summary>
    public static string Greet(string name)
    {
        long sum = 0;
        for (int i = 1; i <= 1000; i++) sum += (long)i * i;
        return $"Hello, {name}, from .NET {Environment.Version} ({System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier}); sum of squares 1..1000 = {sum}";
    }

    /// <summary>Total of an order in cents, with a 10 % discount from 100.00 upward.</summary>
    public static long TotalCents(IReadOnlyList<(int Quantity, long UnitCents)> lines)
    {
        long total = 0;
        foreach (var (quantity, unitCents) in lines) total += quantity * unitCents;
        return total >= 10_000 ? total * 90 / 100 : total;
    }
}
