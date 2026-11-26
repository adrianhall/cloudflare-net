using System.Collections;

namespace Cloudflare.Workers.Http;

/// <summary>The decoded query string of a request. Names are case-sensitive; repeated names keep every value.</summary>
public sealed class QueryCollection : IEnumerable<KeyValuePair<string, string>>
{
    private readonly List<KeyValuePair<string, string>> _items = [];

    /// <summary>Gets an empty collection.</summary>
    public static QueryCollection Empty { get; } = new();

    /// <summary>Gets the number of name/value pairs.</summary>
    public int Count => _items.Count;

    /// <summary>Gets the first value of a name, or <see langword="null"/>.</summary>
    /// <param name="name">The parameter name.</param>
    public string? this[string name]
    {
        get
        {
            foreach (var item in _items)
            {
                if (string.Equals(item.Key, name, StringComparison.Ordinal)) return item.Value;
            }

            return null;
        }
    }

    /// <summary>Gets every value of a name in order.</summary>
    /// <param name="name">The parameter name.</param>
    /// <returns>The values, empty when absent.</returns>
    public IReadOnlyList<string> GetValues(string name)
    {
        var values = new List<string>();
        foreach (var item in _items)
        {
            if (string.Equals(item.Key, name, StringComparison.Ordinal)) values.Add(item.Value);
        }

        return values;
    }

    /// <summary>Parses a query string (with or without the leading <c>?</c>).</summary>
    /// <param name="query">The raw query string.</param>
    /// <returns>The decoded collection.</returns>
    public static QueryCollection Parse(string? query)
    {
        var result = new QueryCollection();
        if (string.IsNullOrEmpty(query)) return result;
        var span = query.AsSpan();
        if (span[0] == '?') span = span[1..];
        while (!span.IsEmpty)
        {
            var amp = span.IndexOf('&');
            var pair = amp < 0 ? span : span[..amp];
            span = amp < 0 ? default : span[(amp + 1)..];
            if (pair.IsEmpty) continue;
            var eq = pair.IndexOf('=');
            var name = eq < 0 ? pair : pair[..eq];
            var value = eq < 0 ? default : pair[(eq + 1)..];
            result._items.Add(new KeyValuePair<string, string>(Decode(name), Decode(value)));
        }

        return result;
    }

    /// <inheritdoc/>
    public IEnumerator<KeyValuePair<string, string>> GetEnumerator() => _items.GetEnumerator();

    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    private static string Decode(ReadOnlySpan<char> text)
    {
        var plain = text.ToString().Replace('+', ' ');
        return Uri.UnescapeDataString(plain);
    }
}
