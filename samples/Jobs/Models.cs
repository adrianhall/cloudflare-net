using System.Text.Json.Serialization;

namespace Jobs;

/// <summary>A job message: <c>text</c> decides what the consumer does (<c>ok</c>, <c>retry-once</c>, <c>fail</c>, anything else is processed).</summary>
public sealed record Job(long Id, string Text);

/// <summary>A mail message: <c>to</c> decides what the single-message consumer does (<c>bad</c> throws, <c>later</c> is retried after 30 seconds).</summary>
public sealed record Mail(string To, string Subject);

/// <summary>A KV listing page.</summary>
public sealed record KeyPage(IReadOnlyList<string> Keys, bool Complete, string? Cursor);

/// <summary>A file listing page.</summary>
public sealed record FilePage(IReadOnlyList<FileEntry> Files, bool Truncated, string? Cursor);

/// <summary>One stored file.</summary>
public sealed record FileEntry(string Key, long Size, string? ContentType);

/// <summary>What the Worker knows about its own work.</summary>
public sealed record Stats(int Keys, string? LastCron, string Region);

/// <summary>JSON metadata (source generation only, DEC-11).</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(Job))]
[JsonSerializable(typeof(Mail))]
[JsonSerializable(typeof(KeyPage))]
[JsonSerializable(typeof(FilePage))]
[JsonSerializable(typeof(Stats))]
public partial class JobsJson : JsonSerializerContext
{
}
