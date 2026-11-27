using System.Globalization;

namespace Todo.Worker;

/// <summary>Validates a <see cref="TodoInput"/>. Pure code with no I/O, so it is easy to unit test.</summary>
public static class TodoValidator
{
    /// <summary>The longest title.</summary>
    public const int MaxTitleLength = 200;

    /// <summary>Checks the input and returns the field errors (empty when valid).</summary>
    /// <param name="input">The parsed body, or null when the body was empty.</param>
    /// <returns>Field name to messages; the keys are the JSON property names.</returns>
    public static Dictionary<string, string[]> Validate(TodoInput? input)
    {
        var errors = new Dictionary<string, string[]>();
        if (input is null)
        {
            errors["body"] = ["A JSON body is required."];
            return errors;
        }

        if (string.IsNullOrWhiteSpace(input.Title)) errors["title"] = ["title is required."];
        else if (input.Title.Length > MaxTitleLength) errors["title"] = [$"title must be at most {MaxTitleLength} characters."];

        if (input.DueDate is not null && !TryParseDate(input.DueDate, out _)) errors["dueDate"] = ["dueDate must be an ISO date, yyyy-MM-dd."];
        return errors;
    }

    /// <summary>Parses <c>yyyy-MM-dd</c> strictly (no time, no other formats).</summary>
    public static bool TryParseDate(string text, out DateOnly date) =>
        DateOnly.TryParseExact(text, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date);
}
