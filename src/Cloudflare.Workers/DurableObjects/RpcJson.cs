using System.Numerics;
using System.ComponentModel;
using System.Globalization;
using System.Text;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>
/// The arguments of a Durable Object RPC call: a JSON array split into the raw text of its elements. The split is a small scanner, not a JSON parser, because
/// loading <c>System.Text.Json</c> costs 15 to 30 ms of CPU on the first use in the interpreter (IMP-58): primitive arguments never need it. For generated code.
/// </summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public sealed class RpcArgs
{
    private static readonly string[] s_none = [];
    private readonly string[] _tokens;

    private RpcArgs(string[] tokens) => _tokens = tokens;

    /// <summary>Gets the number of arguments the array holds.</summary>
    public int Count => _tokens.Length;

    /// <summary>Splits a JSON array. Anything that is not an array has no arguments.</summary>
    /// <param name="json">The JSON text (<c>JSON.stringify</c> output of the caller's argument list).</param>
    /// <returns>The arguments.</returns>
    public static RpcArgs Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        var i = SkipSpace(json, 0);
        if (i >= json.Length || json[i] != '[') return new RpcArgs(s_none);
        i = SkipSpace(json, i + 1);
        if (i < json.Length && json[i] == ']') return new RpcArgs(s_none);
        var tokens = new List<string>();
        while (i < json.Length)
        {
            var start = i;
            var end = ElementEnd(json, i);
            tokens.Add(json[start..end].TrimEnd());
            i = SkipSpace(json, end);
            if (i >= json.Length) throw new FormatException("The RPC arguments are not a complete JSON array.");
            if (json[i] == ']') return new RpcArgs([.. tokens]);
            if (json[i] != ',') throw new FormatException("The RPC arguments are not a JSON array.");
            i = SkipSpace(json, i + 1);
        }

        throw new FormatException("The RPC arguments are not a complete JSON array.");
    }

    /// <summary>Gets the raw JSON text of argument <paramref name="index"/>.</summary>
    /// <param name="index">The position.</param>
    /// <returns>The JSON text.</returns>
    public string Token(int index) => _tokens[index];

    private static int SkipSpace(string s, int i)
    {
        while (i < s.Length && s[i] is ' ' or '\t' or '\r' or '\n') i++;
        return i;
    }

    /// <summary>Finds the end (exclusive) of the value that starts at <paramref name="i"/>: strings and nested containers are skipped whole.</summary>
    private static int ElementEnd(string s, int i)
    {
        var depth = 0;
        var inString = false;
        for (; i < s.Length; i++)
        {
            var c = s[i];
            if (inString)
            {
                if (c == '\\') i++;
                else if (c == '"') inString = false;
                continue;
            }

            switch (c)
            {
                case '"': inString = true; break;
                case '[' or '{': depth++; break;
                case ']' or '}' when depth > 0: depth--; break;
                case ',' or ']' when depth == 0: return i;
            }
        }

        return i;
    }
}

/// <summary>Reads and writes the primitive types of Durable Object RPC arguments and results without System.Text.Json. For generated code.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class RpcJson
{
    /// <summary>Reads argument <paramref name="index"/>.</summary>
    /// <typeparam name="T">A primitive type: string, bool, the integer types, float, double, decimal, <see cref="Guid"/> or <see cref="DateTimeOffset"/> (also nullable).</typeparam>
    /// <param name="args">The arguments.</param>
    /// <param name="index">The position.</param>
    /// <param name="fallback">The value when the array is shorter (the C# default value of the parameter).</param>
    /// <returns>The argument.</returns>
    public static T Arg<T>(RpcArgs args, int index, T fallback)
    {
        ArgumentNullException.ThrowIfNull(args);
        return args.Count <= index ? fallback : Read<T>(args.Token(index));
    }

    /// <summary>Reads one JSON value as a primitive.</summary>
    /// <typeparam name="T">A primitive type (also nullable).</typeparam>
    /// <param name="json">The JSON text of the value.</param>
    /// <returns>The value; <c>null</c> gives the default of <typeparamref name="T"/>.</returns>
    public static T Read<T>(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        if (json == "null") return default!;
        var type = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);
        object value =
            type == typeof(string) ? Unquote(json) :
            type == typeof(bool) ? json == "true" ? true : json == "false" ? false : throw new FormatException($"'{json}' is not a boolean.") :
            type == typeof(int) ? checked((int)Integer(json)) :
            type == typeof(long) ? Integer(json) :
            type == typeof(short) ? checked((short)Integer(json)) :
            type == typeof(byte) ? checked((byte)Integer(json)) :
            type == typeof(double) ? double.Parse(JsonNumber(json), NumberStyles.Float, CultureInfo.InvariantCulture) :
            type == typeof(float) ? float.Parse(JsonNumber(json), NumberStyles.Float, CultureInfo.InvariantCulture) :
            type == typeof(decimal) ? decimal.Parse(json, NumberStyles.Float, CultureInfo.InvariantCulture) :
            type == typeof(Guid) ? Guid.Parse(Unquote(json)) :
            type == typeof(DateTimeOffset) ? DateTimeOffset.Parse(Unquote(json), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind) :
            throw new NotSupportedException($"{typeof(T)} is not a primitive RPC type.");
        return (T)value;
    }

    /// <summary>
    /// Writes a primitive value as JSON text. A <see cref="long"/> is written with its exact digits; a JavaScript caller or callee that reads the number rounds it beyond 2^53 (DEC-27),
    /// so values of that size belong in a string.
    /// </summary>
    /// <typeparam name="T">A primitive type.</typeparam>
    /// <param name="value">The value.</param>
    /// <returns>The JSON text (<c>null</c> for no value).</returns>
    public static string Write<T>(T value)
    {
        if (value is null) return "null";
        return value switch
        {
            string s => Quote(s),
            bool b => b ? "true" : "false",
            int i => i.ToString(CultureInfo.InvariantCulture),
            long l => l.ToString(CultureInfo.InvariantCulture),
            short sh => sh.ToString(CultureInfo.InvariantCulture),
            byte by => by.ToString(CultureInfo.InvariantCulture),
            double d => Finite(d).ToString("R", CultureInfo.InvariantCulture),
            float f => Finite(f).ToString("R", CultureInfo.InvariantCulture),
            decimal m => m.ToString(CultureInfo.InvariantCulture),
            Guid g => "\"" + g.ToString("D") + "\"",
            DateTimeOffset o => "\"" + o.ToString("O", CultureInfo.InvariantCulture) + "\"",
            _ => throw new NotSupportedException($"{typeof(T)} is not a primitive RPC type."),
        };
    }

    /// <summary>Writes a string as a JSON string literal: quotes, backslashes and control characters are escaped, everything else is written as it is.</summary>
    /// <param name="text">The text.</param>
    /// <returns>The JSON string literal.</returns>
    /// <exception cref="ArgumentException">The text holds an unpaired surrogate: it is not valid text, and (like <c>Utf8JsonWriter</c>) the writer refuses it instead of replacing it with U+FFFD.</exception>
    public static string Quote(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var sb = new StringBuilder(text.Length + 2);
        sb.Append('"');
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
            {
                sb.Append(c).Append(text[++i]);
                continue;
            }

            if (char.IsSurrogate(c)) throw new ArgumentException("The text contains an unpaired surrogate and cannot be written as JSON.", nameof(text));
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                case < ' ' or '\u2028' or '\u2029': sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture)); break;
                default: sb.Append(c); break;
            }
        }

        return sb.Append('"').ToString();
    }

    private static T Finite<T>(T value)
        where T : struct, IFloatingPointIeee754<T> => T.IsFinite(value) ? value : throw new ArgumentException("NaN and infinity cannot be sent as JSON numbers.");

    /// <summary>A JSON number starts with a digit or a minus sign and a digit: <c>NaN</c>, <c>Infinity</c>, a leading plus or a lone sign are not JSON and are refused, whatever the number parser would accept.</summary>
    private static string JsonNumber(string token)
    {
        var digit = token.Length > 0 && token[0] == '-' ? 1 : 0;
        if (digit >= token.Length || token[digit] is < '0' or > '9') throw new FormatException($"'{token}' is not a JSON number.");
        return token;
    }

    private static long Integer(string token)
    {
        JsonNumber(token);
        if (long.TryParse(token, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var l)) return l;
        var d = double.Parse(JsonNumber(token), NumberStyles.Float, CultureInfo.InvariantCulture); // 1e3 and 5.0 are integers too
        if (d != Math.Floor(d) || Math.Abs(d) >= 9223372036854775808d) throw new FormatException($"'{token}' is not an integer.");
        return (long)d;
    }

    private static string Unquote(string token)
    {
        if (token.Length < 2 || token[0] != '"' || token[^1] != '"') throw new FormatException($"'{token}' is not a JSON string.");
        if (!token.Contains('\\', StringComparison.Ordinal)) return token[1..^1];
        var sb = new StringBuilder(token.Length);
        for (var i = 1; i < token.Length - 1; i++)
        {
            var c = token[i];
            if (c != '\\')
            {
                sb.Append(c);
                continue;
            }

            var e = token[++i];
            switch (e)
            {
                case '"' or '\\' or '/': sb.Append(e); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                case 'n': sb.Append('\n'); break;
                case 'r': sb.Append('\r'); break;
                case 't': sb.Append('\t'); break;
                case 'u':
                    if (i + 4 >= token.Length) throw new FormatException("A \\u escape needs four hexadecimal digits.");
                    sb.Append((char)int.Parse(token.AsSpan(i + 1, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture));
                    i += 4;
                    break;
                default: throw new FormatException($"'\\{e}' is not a JSON escape.");
            }
        }

        return sb.ToString();
    }
}
