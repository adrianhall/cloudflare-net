using System;
using System.Collections.Generic;
using System.Globalization;

namespace Cloudflare.Workers.Generators;

internal enum SegmentKind
{
    Literal,
    Parameter,
    CatchAll,
}

/// <summary>One constraint of a route parameter, such as <c>int</c> or <c>minlength(3)</c>.</summary>
internal sealed record ConstraintSpec(string Name, int Argument);

/// <summary>One segment of a parsed route template.</summary>
internal sealed record SegmentSpec(SegmentKind Kind, string Text, EquatableArray<ConstraintSpec> Constraints, bool Optional)
{
    /// <summary>The value-type constraint (<c>int</c>, <c>long</c>, <c>guid</c>, <c>bool</c>, <c>alpha</c>) or an empty string.</summary>
    public string TypeConstraint
    {
        get
        {
            foreach (var c in Constraints)
            {
                if (c.Name is "int" or "long" or "guid" or "bool" or "alpha") return c.Name;
            }

            return string.Empty;
        }
    }
}

/// <summary>Parses route templates (spec §7.2): literals, <c>{name}</c>, <c>{name:int}</c>, <c>minlength(n)</c>, <c>maxlength(n)</c>, trailing <c>?</c> and <c>{*catchAll}</c>.</summary>
internal static class RouteTemplate
{
    public static bool TryParse(string template, out SegmentSpec[] segments, out string error)
    {
        var list = new List<SegmentSpec>();
        segments = Array.Empty<SegmentSpec>();
        error = string.Empty;
        var text = template.StartsWith("/", StringComparison.Ordinal) ? template.Substring(1) : template;
        if (text.EndsWith("/", StringComparison.Ordinal)) text = text.Substring(0, text.Length - 1);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (text.Length > 0)
        {
            var parts = text.Split('/');
            for (var i = 0; i < parts.Length; i++)
            {
                var part = parts[i];
                var last = i == parts.Length - 1;
                if (part.Length == 0)
                {
                    error = "the template contains an empty segment";
                    return false;
                }

                if (part[0] != '{' && part.IndexOfAny(new[] { '{', '}' }) < 0)
                {
                    list.Add(new SegmentSpec(SegmentKind.Literal, part, default, false));
                    continue;
                }

                if (part[0] != '{' || part[part.Length - 1] != '}')
                {
                    error = $"segment '{part}' mixes literal text and a parameter";
                    return false;
                }

                var inner = part.Substring(1, part.Length - 2);
                if (inner.StartsWith("*", StringComparison.Ordinal))
                {
                    var catchAll = inner.Substring(1);
                    if (!last)
                    {
                        error = "a catch-all parameter must be the last segment";
                        return false;
                    }

                    if (!IsIdentifier(catchAll) || !names.Add(catchAll))
                    {
                        error = $"invalid or duplicate parameter name '{catchAll}'";
                        return false;
                    }

                    list.Add(new SegmentSpec(SegmentKind.CatchAll, catchAll, default, false));
                    continue;
                }

                var optional = inner.EndsWith("?", StringComparison.Ordinal);
                if (optional) inner = inner.Substring(0, inner.Length - 1);
                if (optional && !last)
                {
                    error = "an optional parameter must be the last segment";
                    return false;
                }

                var pieces = inner.Split(':');
                var name = pieces[0];
                if (!IsIdentifier(name) || !names.Add(name))
                {
                    error = $"invalid or duplicate parameter name '{name}'";
                    return false;
                }

                var constraints = new List<ConstraintSpec>();
                for (var c = 1; c < pieces.Length; c++)
                {
                    if (!TryParseConstraint(pieces[c], out var constraint))
                    {
                        error = $"unknown constraint '{pieces[c]}' on parameter '{name}'";
                        return false;
                    }

                    constraints.Add(constraint!);
                }

                list.Add(new SegmentSpec(SegmentKind.Parameter, name, new EquatableArray<ConstraintSpec>(constraints.ToArray()), optional));
            }
        }

        segments = list.ToArray();
        return true;
    }

    private static bool TryParseConstraint(string text, out ConstraintSpec? constraint)
    {
        constraint = null;
        if (text is "int" or "long" or "guid" or "alpha" or "bool")
        {
            constraint = new ConstraintSpec(text, 0);
            return true;
        }

        foreach (var name in new[] { "minlength", "maxlength" })
        {
            if (text.StartsWith(name + "(", StringComparison.Ordinal) && text.EndsWith(")", StringComparison.Ordinal)
                && int.TryParse(text.Substring(name.Length + 1, text.Length - name.Length - 2), NumberStyles.None, CultureInfo.InvariantCulture, out var arg))
            {
                constraint = new ConstraintSpec(name, arg);
                return true;
            }
        }

        return false;
    }

    private static bool IsIdentifier(string name)
    {
        if (name.Length == 0 || !(char.IsLetter(name[0]) || name[0] == '_')) return false;
        foreach (var c in name)
        {
            if (!(char.IsLetterOrDigit(c) || c == '_')) return false;
        }

        return true;
    }

    /// <summary>The precedence signatures of a template; two routes with the same method and a common signature are ambiguous (CFW0012). An optional last parameter yields two.</summary>
    public static IEnumerable<string> Signatures(SegmentSpec[] segments)
    {
        var withLast = new List<string>();
        foreach (var s in segments) withLast.Add(Describe(s));
        yield return string.Join("/", withLast);
        if (segments.Length > 0 && segments[segments.Length - 1].Optional)
        {
            yield return string.Join("/", withLast.GetRange(0, withLast.Count - 1));
        }
    }

    private static string Describe(SegmentSpec s)
    {
        switch (s.Kind)
        {
            case SegmentKind.Literal:
                return "L:" + s.Text.ToLowerInvariant();
            case SegmentKind.CatchAll:
                return "*";
            default:
                var parts = new List<string>();
                foreach (var c in s.Constraints) parts.Add(c.Name + c.Argument.ToString(CultureInfo.InvariantCulture));
                parts.Sort(StringComparer.Ordinal);
                return "P:" + string.Join(",", parts);
        }
    }

    /// <summary>Specificity key: literals before constrained parameters before plain parameters before optional before catch-all.</summary>
    public static int[] Specificity(SegmentSpec[] segments)
    {
        var key = new int[segments.Length];
        for (var i = 0; i < segments.Length; i++)
        {
            var s = segments[i];
            key[i] = s.Kind == SegmentKind.Literal ? 0
                : s.Kind == SegmentKind.CatchAll ? 4
                : s.Optional ? 3
                : s.Constraints.Length > 0 ? 1 : 2;
        }

        return key;
    }
}
