using System.Text;

namespace Cloudflare.Workers.Generators;

internal static class Names
{
    /// <summary>PascalCase to UPPER_SNAKE_CASE (DEC-30): <c>Db</c> to <c>DB</c>, <c>ApiOrigin</c> to <c>API_ORIGIN</c>, <c>HTTPServer</c> to <c>HTTP_SERVER</c>.</summary>
    public static string UpperSnake(string name) => Snake(name).ToUpperInvariant();

    /// <summary>PascalCase to snake_case: <c>AmountCents</c> to <c>amount_cents</c>, <c>CreatedAt</c> to <c>created_at</c>.</summary>
    public static string Snake(string name)
    {
        var sb = new StringBuilder();
        for (var i = 0; i < name.Length; i++)
        {
            var c = name[i];
            if (char.IsUpper(c) && i > 0)
            {
                var previousLowerOrDigit = char.IsLower(name[i - 1]) || char.IsDigit(name[i - 1]);
                var acronymEnd = char.IsUpper(name[i - 1]) && i + 1 < name.Length && char.IsLower(name[i + 1]);
                if (previousLowerOrDigit || acronymEnd) sb.Append('_');
            }

            sb.Append(char.ToLowerInvariant(c));
        }

        return sb.ToString();
    }

    /// <summary>PascalCase to kebab-case: <c>OrderWorkflow</c> to <c>order-workflow</c>.</summary>
    public static string Kebab(string name) => Snake(name).Replace('_', '-');

    public static bool IsEnvName(string name)
    {
        if (name.Length == 0 || !(char.IsLetter(name[0]) || name[0] == '_')) return false;
        foreach (var c in name)
        {
            if (!(char.IsLetterOrDigit(c) || c == '_')) return false;
        }

        return true;
    }
}
