using System.Text.Json.Serialization;

namespace Todo.Worker;

/// <summary>A todo, as stored in D1 (columns are the snake_case of the property names) and as returned by the API.</summary>
/// <param name="Id">The database id (an integer: see the README for why not a GUID).</param>
/// <param name="Title">1 to 200 characters.</param>
/// <param name="Notes">Free text, optional.</param>
/// <param name="Completed">Whether the todo is done.</param>
/// <param name="DueDate">A calendar date, <c>yyyy-MM-dd</c>, optional.</param>
/// <param name="CreatedAt">When the todo was created (UTC).</param>
/// <param name="UpdatedAt">When the todo last changed (UTC).</param>
[D1Row]
public sealed partial record TodoItem(long Id, string Title, string? Notes, bool Completed, string? DueDate, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt);

/// <summary>The body of <c>POST /todos</c> and <c>PUT /todos/{id}</c>. Everything is nullable so that a missing field is a validation error, not a parse error.</summary>
public sealed record TodoInput(string? Title, string? Notes, bool? Completed, string? DueDate);

/// <summary>One page of the list. <c>NextCursor</c> is null on the last page; pass it back as <c>?cursor=</c>.</summary>
public sealed record TodoPage(List<TodoItem> Items, string? NextCursor);

/// <summary>An RFC 9457 problem (<c>application/problem+json</c>); <c>Errors</c> maps a field name to its messages, like ASP.NET Core's ValidationProblemDetails.</summary>
public sealed record Problem(string Title, int Status, string? Detail = null, Dictionary<string, string[]>? Errors = null);

/// <summary>JSON metadata. Serialization is source-generated only (no reflection), so every type that crosses a boundary is listed here (CFW0006).</summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(TodoItem))]
[JsonSerializable(typeof(TodoInput))]
[JsonSerializable(typeof(TodoPage))]
[JsonSerializable(typeof(Problem))]
public partial class AppJson : JsonSerializerContext;
