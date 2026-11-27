using System.ComponentModel;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Cloudflare.Workers.DurableObjects;

namespace Cloudflare.Workers.Workflows;

/// <summary>Where the type metadata of the project's <c>JsonSerializerContext</c> classes is found at run time. The generator registers a resolver when the module loads. For generated code.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class JsonInfoRegistry
{
    private static Func<Type, JsonTypeInfo?>? s_resolver;

    /// <summary>Registers the resolver.</summary>
    /// <param name="resolver">Returns the metadata of a type, or <see langword="null"/> when no context covers it.</param>
    public static void Register(Func<Type, JsonTypeInfo?> resolver) => s_resolver = resolver;

    /// <summary>Gets the metadata of <typeparamref name="T"/>.</summary>
    /// <typeparam name="T">The type.</typeparam>
    /// <returns>The metadata.</returns>
    /// <exception cref="InvalidOperationException">No context of the project covers the type.</exception>
    public static JsonTypeInfo<T> Get<T>() =>
        s_resolver?.Invoke(typeof(T)) as JsonTypeInfo<T>
        ?? throw new InvalidOperationException($"No JsonSerializerContext of this project covers {typeof(T)}: add [JsonSerializable(typeof({typeof(T).Name}))] to a context.");
}

/// <summary>Reads and writes workflow payloads, step results and outputs: primitives without System.Text.Json (the envelope of IMP-58), everything else through the project's context.</summary>
internal static class WorkflowJson
{
    /// <summary>The limit of a step result (a platform limit).</summary>
    internal const int MaxStepResultBytes = 1024 * 1024;

    internal static bool IsPrimitive(Type type)
    {
        var t = Nullable.GetUnderlyingType(type) ?? type;
        return t == typeof(string) || t == typeof(bool) || t == typeof(int) || t == typeof(long) || t == typeof(short) || t == typeof(byte)
            || t == typeof(double) || t == typeof(float) || t == typeof(decimal) || t == typeof(Guid) || t == typeof(DateTimeOffset);
    }

    internal static T Read<T>(string json)
    {
        if (json == "null" || json.Length == 0) return default!;
        return IsPrimitive(typeof(T)) ? RpcJson.Read<T>(json) : JsonSerializer.Deserialize(json, JsonInfoRegistry.Get<T>())!;
    }

    internal static string Write<T>(T value)
    {
        if (value is null) return "null";
        return IsPrimitive(typeof(T)) ? RpcJson.Write(value) : JsonSerializer.Serialize(value, JsonInfoRegistry.Get<T>());
    }
}
