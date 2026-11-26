using System.Collections;
using System.Diagnostics.CodeAnalysis;

namespace Cloudflare.Workers.Http;

/// <summary>A case-insensitive collection of HTTP headers that keeps repeated names (such as <c>Set-Cookie</c>) in order.</summary>
public sealed class HeadersCollection : IEnumerable<KeyValuePair<string, string>>
{
    private readonly List<KeyValuePair<string, string>> _items = [];

    /// <summary>Gets the number of header lines.</summary>
    public int Count => _items.Count;

    /// <summary>Gets or sets a header. The getter returns the first value or <see langword="null"/>; the setter replaces every value.</summary>
    /// <param name="name">The header name (case-insensitive).</param>
    public string? this[string name]
    {
        get => TryGetValue(name, out var value) ? value : null;
        set
        {
            if (value is null) Remove(name);
            else Set(name, value);
        }
    }

    /// <summary>Appends a header line, keeping existing lines of the same name.</summary>
    /// <param name="name">The header name.</param>
    /// <param name="value">The header value. Line breaks are replaced by spaces.</param>
    public void Add(string name, string value)
    {
        ArgumentException.ThrowIfNullOrEmpty(name);
        ArgumentNullException.ThrowIfNull(value);
        _items.Add(new KeyValuePair<string, string>(name, Sanitize(value)));
    }

    /// <summary>Replaces every line of a header with a single value.</summary>
    /// <param name="name">The header name.</param>
    /// <param name="value">The header value.</param>
    public void Set(string name, string value)
    {
        Remove(name);
        Add(name, value);
    }

    /// <summary>Removes every line of a header.</summary>
    /// <param name="name">The header name.</param>
    /// <returns><see langword="true"/> when at least one line was removed.</returns>
    public bool Remove(string name) => _items.RemoveAll(i => string.Equals(i.Key, name, StringComparison.OrdinalIgnoreCase)) > 0;

    /// <summary>Tests whether a header exists.</summary>
    /// <param name="name">The header name.</param>
    /// <returns><see langword="true"/> when present.</returns>
    public bool Contains(string name) => TryGetValue(name, out _);

    /// <summary>Gets the first value of a header.</summary>
    /// <param name="name">The header name.</param>
    /// <param name="value">The first value when found.</param>
    /// <returns><see langword="true"/> when found.</returns>
    public bool TryGetValue(string name, [NotNullWhen(true)] out string? value)
    {
        foreach (var item in _items)
        {
            if (string.Equals(item.Key, name, StringComparison.OrdinalIgnoreCase))
            {
                value = item.Value;
                return true;
            }
        }

        value = null;
        return false;
    }

    /// <summary>Gets every value of a header in order.</summary>
    /// <param name="name">The header name.</param>
    /// <returns>The values, empty when the header is absent.</returns>
    public IReadOnlyList<string> GetValues(string name)
    {
        List<string>? values = null;
        foreach (var item in _items)
        {
            if (string.Equals(item.Key, name, StringComparison.OrdinalIgnoreCase)) (values ??= []).Add(item.Value);
        }

        return values ?? (IReadOnlyList<string>)Array.Empty<string>();
    }

    /// <inheritdoc/>
    public IEnumerator<KeyValuePair<string, string>> GetEnumerator() => _items.GetEnumerator();

    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    private static string Sanitize(string value) =>
        value.AsSpan().IndexOfAny('\r', '\n') < 0 ? value : value.Replace("\r\n", " ").Replace('\r', ' ').Replace('\n', ' ');
}
