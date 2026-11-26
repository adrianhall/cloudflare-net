using System.ComponentModel;
using System.Globalization;
using System.Text.Json;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>Reads and writes the primitive types of Durable Object RPC arguments and results without a <c>JsonSerializerContext</c>. For generated code.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class RpcJson
{
    /// <summary>Reads argument <paramref name="index"/> of a JSON array.</summary>
    /// <typeparam name="T">A primitive type: string, bool, the integer types, float, double, decimal, <see cref="Guid"/> or <see cref="DateTimeOffset"/> (also nullable).</typeparam>
    /// <param name="args">The JSON array.</param>
    /// <param name="index">The position.</param>
    /// <param name="fallback">The value when the array is shorter (the C# default value of the parameter).</param>
    /// <returns>The argument.</returns>
    public static T Arg<T>(JsonElement args, int index, T fallback)
    {
        if (args.ValueKind != JsonValueKind.Array || args.GetArrayLength() <= index) return fallback;
        var e = args[index];
        if (e.ValueKind == JsonValueKind.Null) return default!;
        var type = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);
        object value =
            type == typeof(string) ? e.GetString()! :
            type == typeof(bool) ? e.GetBoolean() :
            type == typeof(int) ? e.GetInt32() :
            type == typeof(long) ? e.GetInt64() :
            type == typeof(short) ? e.GetInt16() :
            type == typeof(byte) ? e.GetByte() :
            type == typeof(double) ? e.GetDouble() :
            type == typeof(float) ? e.GetSingle() :
            type == typeof(decimal) ? e.GetDecimal() :
            type == typeof(Guid) ? e.GetGuid() :
            type == typeof(DateTimeOffset) ? e.GetDateTimeOffset() :
            throw new NotSupportedException($"{typeof(T)} is not a primitive RPC type.");
        return (T)value;
    }

    /// <summary>Writes a primitive value as JSON text.</summary>
    /// <typeparam name="T">A primitive type.</typeparam>
    /// <param name="value">The value.</param>
    /// <returns>The JSON text (<c>null</c> for no value).</returns>
    public static string Write<T>(T value)
    {
        if (value is null) return "null";
        return value switch
        {
            string s => JsonSerializer.Serialize(s, RpcContext.Default.String),
            bool b => b ? "true" : "false",
            int i => i.ToString(CultureInfo.InvariantCulture),
            long l => l.ToString(CultureInfo.InvariantCulture),
            short sh => sh.ToString(CultureInfo.InvariantCulture),
            byte by => by.ToString(CultureInfo.InvariantCulture),
            double d => d.ToString("R", CultureInfo.InvariantCulture),
            float f => f.ToString("R", CultureInfo.InvariantCulture),
            decimal m => m.ToString(CultureInfo.InvariantCulture),
            Guid g => "\"" + g.ToString("D") + "\"",
            DateTimeOffset o => "\"" + o.ToString("O", CultureInfo.InvariantCulture) + "\"",
            _ => throw new NotSupportedException($"{typeof(T)} is not a primitive RPC type."),
        };
    }
}

[System.Text.Json.Serialization.JsonSerializable(typeof(string))]
internal sealed partial class RpcContext : System.Text.Json.Serialization.JsonSerializerContext
{
}
