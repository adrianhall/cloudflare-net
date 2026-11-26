using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Cloudflare.Workers.Bindings;

/// <summary>Declares a Queues producer binding on an <c>[WorkerEnv]</c> property of type <see cref="QueueProducer{T}"/>.</summary>
/// <param name="resource">The queue name.</param>
[AttributeUsage(AttributeTargets.Property, AllowMultiple = false)]
public sealed class QueueProducerAttribute(string resource) : Attribute
{
    /// <summary>Gets the queue name (the resource name).</summary>
    public string Resource { get; } = resource;

    /// <summary>Gets or sets the env binding name; it defaults to the property name in UPPER_SNAKE_CASE.</summary>
    public string? Name { get; init; }
}

/// <summary>Options of a send.</summary>
public sealed class QueueSendOptions
{
    /// <summary>Gets the delay before the message becomes visible to consumers; 0 to 24 hours.</summary>
    public TimeSpan? Delay { get; init; }
}

/// <summary>A Queues producer. Create it through the generated <c>Env</c> (<c>[QueueProducer("jobs")]</c>).</summary>
/// <typeparam name="T">The message body type; it is sent as JSON through the project's source-generated context.</typeparam>
public readonly struct QueueProducer<T>
{
    /// <summary>The largest message in bytes, including the ~100 bytes of platform metadata.</summary>
    public const int MaxMessageBytes = 128 * 1000;

    /// <summary>The platform's metadata allowance counted against <see cref="MaxMessageBytes"/>.</summary>
    public const int MetadataBytes = 100;

    /// <summary>The most messages of one batch.</summary>
    public const int MaxBatchMessages = 100;

    /// <summary>The largest batch in bytes.</summary>
    public const int MaxBatchBytes = 256 * 1000;

    /// <summary>The longest delay.</summary>
    public static readonly TimeSpan MaxDelay = TimeSpan.FromHours(24);

    private const string Kind = "queue";
    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Initializes a binding wrapper. For generated code.</summary>
    /// <param name="envHandle">The host handle of the platform <c>env</c>.</param>
    /// <param name="binding">The env binding name.</param>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public QueueProducer(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    private string Binding => _binding ?? throw new MissingBindingException("The queue producer binding is not initialised.");

    /// <summary>Sends one message.</summary>
    /// <param name="message">The body.</param>
    /// <param name="typeInfo">Source-generated JSON metadata (the generated overload without it needs no argument).</param>
    /// <param name="options">The delay.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the platform accepted the message.</returns>
    /// <exception cref="ArgumentException">The message is larger than 128 KB including metadata.</exception>
    public async ValueTask SendAsync(T message, JsonTypeInfo<T> typeInfo, QueueSendOptions? options = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        var body = JsonSerializer.SerializeToUtf8Bytes(message, typeInfo);
        CheckMessage(body.Length);
        var delay = DelaySeconds(options);
        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "send");
            if (delay is { } d) w.WriteNumber("delaySeconds", d);
        }), body, ct).ConfigureAwait(false);
    }

    /// <summary>Sends up to 100 messages (256 KB in all) in one call.</summary>
    /// <param name="messages">The bodies.</param>
    /// <param name="typeInfo">Source-generated JSON metadata.</param>
    /// <param name="options">The delay, applied to every message.</param>
    /// <param name="ct">Honoured only before dispatch.</param>
    /// <returns>A task that completes when the platform accepted the batch.</returns>
    /// <exception cref="ArgumentException">More than 100 messages, a message over 128 KB, or the batch over 256 KB.</exception>
    public async ValueTask SendBatchAsync(IEnumerable<T> messages, JsonTypeInfo<T> typeInfo, QueueSendOptions? options = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(messages);
        ArgumentNullException.ThrowIfNull(typeInfo);
        var bodies = messages.Select(m => JsonSerializer.SerializeToUtf8Bytes(m, typeInfo)).ToList();
        if (bodies.Count == 0) throw new ArgumentException("A batch needs at least one message.", nameof(messages));
        if (bodies.Count > MaxBatchMessages) throw new ArgumentException($"A batch has at most {MaxBatchMessages} messages; this one has {bodies.Count}.", nameof(messages));
        long total = 0;
        foreach (var b in bodies)
        {
            CheckMessage(b.Length);
            total += b.Length;
        }

        if (total > MaxBatchBytes) throw new ArgumentException($"A batch is at most {MaxBatchBytes} bytes; this one has {total}.", nameof(messages));
        var delay = DelaySeconds(options);
        var all = new byte[(int)total];
        var offset = 0;
        foreach (var b in bodies)
        {
            b.CopyTo(all, offset);
            offset += b.Length;
        }

        using var response = await BindingClient.CallAsync(_envHandle, Kind, Binding, BindingClient.Head(w =>
        {
            w.WriteString("op", "sendBatch");
            if (delay is { } d) w.WriteNumber("delaySeconds", d);
            w.WriteStartArray("lengths");
            foreach (var b in bodies) w.WriteNumberValue(b.Length);
            w.WriteEndArray();
        }), all, ct).ConfigureAwait(false);
    }

    private static void CheckMessage(int bytes)
    {
        if (bytes + MetadataBytes > MaxMessageBytes) throw new ArgumentException($"A queue message is at most {MaxMessageBytes} bytes including about {MetadataBytes} bytes of metadata; this body has {bytes}.", "message");
    }

    private static long? DelaySeconds(QueueSendOptions? options)
    {
        if (options?.Delay is not { } delay) return null;
        if (delay < TimeSpan.Zero || delay > MaxDelay) throw new ArgumentOutOfRangeException(nameof(options), "The delay is 0 to 24 hours.");
        return (long)delay.TotalSeconds;
    }
}
