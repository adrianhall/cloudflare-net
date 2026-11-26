using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Cloudflare.Workers;

/// <summary>Marks the parameter of a handler that runs on a cron schedule (a 5-field Cloudflare cron expression; 6-field NCRONTAB is rejected by <c>CFW0004</c>).</summary>
/// <param name="schedule">The cron expression, for example <c>0 2 * * *</c>.</param>
[AttributeUsage(AttributeTargets.Parameter, AllowMultiple = false)]
public sealed class CronTriggerAttribute(string schedule) : Attribute
{
    /// <summary>Gets the cron expression.</summary>
    public string Schedule { get; } = schedule;
}

/// <summary>Marks the parameter of a handler that consumes a queue: <see cref="QueueBatch{T}"/> or <see cref="QueueMessage{T}"/>.</summary>
/// <param name="queue">The queue name.</param>
[AttributeUsage(AttributeTargets.Parameter, AllowMultiple = false)]
public sealed class QueueConsumerAttribute(string queue) : Attribute
{
    /// <summary>Gets the queue name.</summary>
    public string Queue { get; } = queue;

    /// <summary>Gets or sets the most messages per batch (1 to 100, default 10).</summary>
    public int MaxBatchSize { get; init; } = 10;

    /// <summary>Gets or sets the seconds to wait to fill a batch (0 to 60, default 5).</summary>
    public int MaxBatchTimeoutSeconds { get; init; } = 5;

    /// <summary>Gets or sets the retries before a message is dropped or dead-lettered (0 to 100, default 3).</summary>
    public int MaxRetries { get; init; } = 3;

    /// <summary>Gets or sets the queue that receives messages that exhausted their retries.</summary>
    public string? DeadLetterQueue { get; init; }
}

/// <summary>The scheduled event of a <see cref="CronTriggerAttribute"/> handler.</summary>
public sealed class CronContext
{
    internal CronContext(string schedule, DateTimeOffset scheduledTime)
    {
        Schedule = schedule;
        ScheduledTime = scheduledTime;
    }

    /// <summary>Gets the cron expression that fired.</summary>
    public string Schedule { get; }

    /// <summary>Gets the time the platform scheduled this run for.</summary>
    public DateTimeOffset ScheduledTime { get; }

    /// <summary>Creates a context. For generated code.</summary>
    /// <param name="schedule">The cron expression.</param>
    /// <param name="scheduledTimeMs">The scheduled time in Unix milliseconds.</param>
    /// <returns>The context.</returns>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public static CronContext Create(string schedule, double scheduledTimeMs) => new(schedule, DateTimeOffset.FromUnixTimeMilliseconds((long)scheduledTimeMs));
}

/// <summary>One message of a queue batch. Acknowledge it with <see cref="Ack"/> or ask for another attempt with <see cref="Retry"/>.</summary>
/// <typeparam name="T">The body type.</typeparam>
public sealed class QueueMessage<T>
{
    internal QueueMessage(int index, string id, DateTimeOffset timestamp, int attempts, T body)
    {
        Index = index;
        Id = id;
        Timestamp = timestamp;
        Attempts = attempts;
        Body = body;
    }

    internal int Index { get; }

    internal bool Acked { get; private set; }

    internal TimeSpan? RetryDelay { get; private set; }

    internal bool RetryRequested { get; private set; }

    /// <summary>Gets the platform's message id.</summary>
    public string Id { get; }

    /// <summary>Gets when the message was sent.</summary>
    public DateTimeOffset Timestamp { get; }

    /// <summary>Gets the delivery attempt, starting at 1.</summary>
    public int Attempts { get; }

    /// <summary>Gets the body.</summary>
    public T Body { get; }

    /// <summary>Marks the message as processed: it is not delivered again even if the handler later fails.</summary>
    public void Ack()
    {
        Acked = true;
        RetryRequested = false;
    }

    /// <summary>Acknowledges the message unless the handler asked for a retry. For generated code (single-message consumers).</summary>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public void AckUnlessRetried()
    {
        if (!RetryRequested) Ack();
    }

    /// <summary>Asks for the message to be delivered again unless the handler already acknowledged it: an explicit <see cref="Ack"/> is never overridden by an exception that follows. For generated code (single-message consumers).</summary>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public void RetryUnlessAcked()
    {
        if (!Acked) Retry();
    }

    /// <summary>Asks for the message to be delivered again.</summary>
    /// <param name="delay">How long to wait first; <see langword="null"/> uses the queue's retry delay.</param>
    public void Retry(TimeSpan? delay = null)
    {
        if (delay is { } d && (d < TimeSpan.Zero || d > TimeSpan.FromHours(24))) throw new ArgumentOutOfRangeException(nameof(delay), "The retry delay is 0 to 24 hours.");
        RetryRequested = true;
        RetryDelay = delay;
        Acked = false;
    }
}

/// <summary>
/// A batch of queue messages. <see cref="Messages"/> holds the messages whose body could be decoded as <typeparamref name="T"/>: a message that cannot be decoded is logged
/// (a warning with its id and the reason) and retried on its own, so it reaches the dead-letter queue after the maximum number of retries, and the handler never sees it.
/// If no message of a delivery can be decoded the handler is not called.
/// </summary>
/// <typeparam name="T">The body type.</typeparam>
public sealed class QueueBatch<T>
{
    private bool _ackAll;
    private bool _retryAll;
    private TimeSpan? _retryAllDelay;

    private readonly List<int> _undecodable = [];

    internal QueueBatch(string queue, IReadOnlyList<QueueMessage<T>> messages)
    {
        Queue = queue;
        Messages = messages;
    }

    /// <summary>Gets the queue the messages came from.</summary>
    public string Queue { get; }

    /// <summary>Gets the messages, oldest first.</summary>
    public IReadOnlyList<QueueMessage<T>> Messages { get; }

    /// <summary>Acknowledges every message.</summary>
    public void AckAll() => _ackAll = true;

    /// <summary>Asks for every message that is not acknowledged individually to be delivered again.</summary>
    /// <param name="delay">How long to wait first; <see langword="null"/> uses the queue's retry delay.</param>
    public void RetryAll(TimeSpan? delay = null)
    {
        _retryAll = true;
        _retryAllDelay = delay;
    }

    /// <summary>Parses the host's batch frame. For generated code.</summary>
    /// <param name="frame">UTF-8 JSON: <c>{"queue":…,"messages":[{"id","timestamp","attempts","body"}]}</c>.</param>
    /// <param name="typeInfo">Source-generated JSON metadata of the body.</param>
    /// <param name="context">The invocation, whose logger reports a message that cannot be decoded.</param>
    /// <returns>The batch of the decodable messages; the others are marked for retry.</returns>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public static QueueBatch<T> Parse(byte[] frame, JsonTypeInfo<T> typeInfo, WorkerContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        using var document = JsonDocument.Parse(frame);
        var root = document.RootElement;
        var queue = root.GetProperty("queue").GetString() ?? string.Empty;
        var messages = new List<QueueMessage<T>>();
        var undecodable = new List<int>();
        var index = 0;
        foreach (var m in root.GetProperty("messages").EnumerateArray())
        {
            var id = m.TryGetProperty("id", out var idElement) ? idElement.GetString() ?? string.Empty : string.Empty;
            try
            {
                var body = JsonSerializer.Deserialize(m.GetProperty("body"), typeInfo) ?? throw new JsonException("the body is null");
                messages.Add(new QueueMessage<T>(index, id, DateTimeOffset.FromUnixTimeMilliseconds((long)m.GetProperty("timestamp").GetDouble()), m.GetProperty("attempts").GetInt32(), body));
            }
            catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
            {
                undecodable.Add(index);
                // The reason is the serializer's message: it names a path in the body, never the body itself.
                context.GetLogger("Cloudflare.Workers.Queues").Log(Logging.LogLevel.Warning, default, null, "Queue message {MessageId} of queue {Queue} cannot be decoded as {BodyType}: {Reason}; it will be retried and reaches the dead-letter queue after the maximum retries", [id, queue, typeof(T).Name, e.Message]);
            }

            index++;
        }

        var batch = new QueueBatch<T>(queue, messages);
        batch._undecodable.AddRange(undecodable);
        return batch;
    }

    /// <summary>Encodes what the handler decided, for the host to apply to the platform batch. For generated code.</summary>
    /// <param name="failed">Whether the handler threw: the host then applies explicit acks and fails the invocation so the platform retries the rest.</param>
    /// <returns>Lines: <c>ok</c> or <c>error</c>, then <c>ackAll</c>, <c>retryAll\t&lt;sec&gt;</c>, <c>ack\t&lt;index&gt;</c> or <c>retry\t&lt;index&gt;\t&lt;sec&gt;</c>.</returns>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public byte[] Instructions(bool failed)
    {
        var sb = new StringBuilder(failed ? "error" : "ok");
        if (_ackAll) sb.Append("\nackAll");
        if (_retryAll) sb.Append("\nretryAll\t").Append(Seconds(_retryAllDelay));
        foreach (var i in _undecodable) sb.Append("\nretry\t").Append(i).Append("\t-");
        foreach (var m in Messages)
        {
            if (m.Acked) sb.Append("\nack\t").Append(m.Index);
            else if (m.RetryRequested) sb.Append("\nretry\t").Append(m.Index).Append('\t').Append(Seconds(m.RetryDelay));
        }

        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    private static string Seconds(TimeSpan? delay) => delay is { } d ? ((long)d.TotalSeconds).ToString(System.Globalization.CultureInfo.InvariantCulture) : "-";
}
