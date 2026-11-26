using System.Text.Json.Serialization;

namespace CounterApp;

/// <summary>What the object's own <c>fetch</c> reports.</summary>
public sealed record CounterStats(long Count, int Inits, int Alarms, string Id);

/// <summary>A note row, mapped from SQL with the generated <c>[D1Row]</c> mapper (the same path D1 uses).</summary>
[D1Row]
public sealed partial record Note(long Id, string Text, double? Score, byte[]? Data);

/// <summary>JSON metadata (source generation only, DEC-11): RPC arguments and results that are not primitives.</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(string[]))]
[JsonSerializable(typeof(CounterStats))]
[JsonSerializable(typeof(Note))]
[JsonSerializable(typeof(Note[]))]
[JsonSerializable(typeof(int[]))]
public partial class CounterJson : JsonSerializerContext
{
}
