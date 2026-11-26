using System;
using System.Globalization;

namespace Cloudflare.Workers.Generators;

/// <summary>Validates the 5-field cron expressions Cloudflare accepts (minute hour day-of-month month day-of-week). A 6-field NCRONTAB expression is rejected (CFW0004).</summary>
internal static class CronValidator
{
    private static readonly string[] Months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    private static readonly string[] Days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

    /// <summary>Returns null when the expression is valid, otherwise the message of the diagnostic.</summary>
    internal static string? Validate(string? expression)
    {
        if (string.IsNullOrWhiteSpace(expression)) return "The cron expression is empty.";
        var fields = expression!.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length == 6)
        {
            return $"'{expression}' has 6 fields (NCRONTAB: seconds first). Cloudflare cron triggers have 5 fields (minute hour day-of-month month day-of-week) and no seconds: use '{string.Join(" ", fields, 1, 5)}'.";
        }

        if (fields.Length != 5) return $"'{expression}' has {fields.Length} fields; a Cloudflare cron expression has 5 (minute hour day-of-month month day-of-week).";
        string[] names = ["minute", "hour", "day-of-month", "month", "day-of-week"];
        int[] min = [0, 0, 1, 1, 0];
        int[] max = [59, 23, 31, 12, 7];
        for (var i = 0; i < 5; i++)
        {
            var problem = Field(fields[i], min[i], max[i], i == 3 ? Months : i == 4 ? Days : null, i == 3 ? 1 : 0, i == 2, i == 4);
            if (problem is not null) return $"Invalid {names[i]} field '{fields[i]}' in '{expression}': {problem}.";
        }

        return null;
    }

    private static string? Field(string field, int min, int max, string[]? names, int nameBase, bool allowDayOfMonthSpecials, bool allowDayOfWeekSpecials)
    {
        foreach (var item in field.Split(','))
        {
            if (item.Length == 0) return "empty list item";
            var step = item;
            var slash = item.IndexOf('/');
            if (slash >= 0)
            {
                if (!int.TryParse(item.Substring(slash + 1), NumberStyles.None, CultureInfo.InvariantCulture, out var stepValue) || stepValue < 1) return "the step after '/' must be a positive number";
                step = item.Substring(0, slash);
            }

            if (step == "*") continue;
            if (allowDayOfMonthSpecials && (step is "L" or "LW" || (step.Length > 1 && step[step.Length - 1] == 'W' && int.TryParse(step.Substring(0, step.Length - 1), NumberStyles.None, CultureInfo.InvariantCulture, out var w) && w >= 1 && w <= 31))) continue;
            if (allowDayOfWeekSpecials)
            {
                var hash = step.IndexOf('#');
                if (hash > 0 && Value(step.Substring(0, hash), min, max, names, nameBase) is not null && int.TryParse(step.Substring(hash + 1), NumberStyles.None, CultureInfo.InvariantCulture, out var nth) && nth is >= 1 and <= 5) continue;
                if (step.Length > 1 && step[step.Length - 1] == 'L' && Value(step.Substring(0, step.Length - 1), min, max, names, nameBase) is not null) continue;
            }

            var dash = step.IndexOf('-');
            if (dash > 0)
            {
                var from = Value(step.Substring(0, dash), min, max, names, nameBase);
                var to = Value(step.Substring(dash + 1), min, max, names, nameBase);
                if (from is null || to is null) return $"'{step}' is not a valid range (allowed {min}-{max})";
                if (from > to) return $"the range '{step}' runs backwards";
                continue;
            }

            if (Value(step, min, max, names, nameBase) is null) return $"'{step}' is not allowed (allowed {min}-{max}{(names is null ? string.Empty : " or a name")})";
        }

        return null;
    }

    private static int? Value(string text, int min, int max, string[]? names, int nameBase)
    {
        if (int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var n)) return n >= min && n <= max ? n : null;
        if (names is not null)
        {
            var index = Array.IndexOf(names, text.ToUpperInvariant());
            if (index >= 0) return index + nameBase;
        }

        return null;
    }

    /// <summary>
    /// The 5-field expression that does the same, for the mistakes with an exact equivalent, with the title of the code fix; <see langword="null"/> otherwise.
    /// A 6-field NCRONTAB expression whose seconds field is <c>0</c> (or <c>00</c>) loses it; the macros the platform does not accept (<c>@hourly</c>, <c>@daily</c>,
    /// <c>@midnight</c>, <c>@weekly</c>, <c>@monthly</c>, <c>@yearly</c>, <c>@annually</c>) become their 5-field spelling. Seconds other than 0 have no equivalent.
    /// </summary>
    internal static (string Fixed, string Title)? Suggest(string? expression)
    {
        if (string.IsNullOrWhiteSpace(expression)) return null;
        var trimmed = expression!.Trim();
        if (trimmed.StartsWith("@", StringComparison.Ordinal))
        {
            string? five = trimmed.ToLowerInvariant() switch
            {
                "@hourly" => "0 * * * *",
                "@daily" or "@midnight" => "0 0 * * *",
                "@weekly" => "0 0 * * SUN",
                "@monthly" => "0 0 1 * *",
                "@yearly" or "@annually" => "0 0 1 1 *",
                _ => null,
            };
            return five is null ? null : (five, $"Replace '{trimmed}' with '{five}'");
        }

        var fields = trimmed.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length == 6 && (fields[0] == "0" || fields[0] == "00"))
        {
            var five = string.Join(" ", fields, 1, 5);
            return Validate(five) is null ? (five, "Remove the seconds field") : null;
        }

        return null;
    }
}
