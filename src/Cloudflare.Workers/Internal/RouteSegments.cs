using System.ComponentModel;
using System.Globalization;

namespace Cloudflare.Workers.Internal;

/// <summary>Walks the segments of a request path without allocating. Used by generated routers.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public ref struct RouteSegments
{
    private ReadOnlySpan<char> _rest;

    /// <summary>Initializes a walker over a path such as <c>/hello/Ada</c>.</summary>
    /// <param name="path">The raw path.</param>
    public RouteSegments(ReadOnlySpan<char> path)
    {
        _rest = path.StartsWith('/') ? path[1..] : path;
        // A single trailing slash is insignificant ("/a/" matches "/a"), the root path has no segments.
        if (_rest.EndsWith('/')) _rest = _rest[..^1];
        Done = _rest.IsEmpty;
    }

    private bool Done { get; set; }

    /// <summary>Gets a value indicating whether every segment was consumed.</summary>
    public readonly bool AtEnd => Done;

    /// <summary>Takes the next segment.</summary>
    /// <param name="segment">The segment, still percent-encoded.</param>
    /// <returns><see langword="false"/> when no segments remain.</returns>
    public bool TryNext(out ReadOnlySpan<char> segment)
    {
        if (Done)
        {
            segment = default;
            return false;
        }

        var slash = _rest.IndexOf('/');
        if (slash < 0)
        {
            segment = _rest;
            _rest = default;
            Done = true;
        }
        else
        {
            segment = _rest[..slash];
            _rest = _rest[(slash + 1)..];
        }

        return true;
    }

    /// <summary>Takes everything that remains (for a catch-all parameter), possibly empty.</summary>
    /// <returns>The remaining path, still percent-encoded.</returns>
    public ReadOnlySpan<char> TakeRest()
    {
        var rest = _rest;
        _rest = default;
        Done = true;
        return rest;
    }
}

/// <summary>Constraint checks and value conversion for generated routers.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public static class RouteValues
{
    /// <summary>Tests an <c>int</c> constraint.</summary>
    /// <param name="segment">The segment.</param>
    /// <returns><see langword="true"/> when it parses as an invariant <see cref="int"/>.</returns>
    public static bool IsInt(ReadOnlySpan<char> segment) => int.TryParse(segment, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _);

    /// <summary>Tests a <c>long</c> constraint.</summary>
    /// <param name="segment">The segment.</param>
    /// <returns><see langword="true"/> when it parses as an invariant <see cref="long"/>.</returns>
    public static bool IsLong(ReadOnlySpan<char> segment) => long.TryParse(segment, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _);

    /// <summary>Tests a <c>guid</c> constraint.</summary>
    /// <param name="segment">The segment.</param>
    /// <returns><see langword="true"/> when it parses as a <see cref="Guid"/>.</returns>
    public static bool IsGuid(ReadOnlySpan<char> segment) => Guid.TryParse(segment, out _);

    /// <summary>Tests a <c>bool</c> constraint.</summary>
    /// <param name="segment">The segment.</param>
    /// <returns><see langword="true"/> for <c>true</c> or <c>false</c> in any case.</returns>
    public static bool IsBool(ReadOnlySpan<char> segment) => bool.TryParse(segment, out _);

    /// <summary>Tests an <c>alpha</c> constraint.</summary>
    /// <param name="segment">The segment.</param>
    /// <returns><see langword="true"/> for a non-empty run of ASCII letters.</returns>
    public static bool IsAlpha(ReadOnlySpan<char> segment)
    {
        if (segment.IsEmpty) return false;
        foreach (var c in segment)
        {
            if (!char.IsAsciiLetter(c)) return false;
        }

        return true;
    }

    /// <summary>Converts a segment to <see cref="int"/>.</summary>
    /// <param name="segment">A segment that passed <see cref="IsInt"/>.</param>
    /// <returns>The value.</returns>
    public static int ToInt(ReadOnlySpan<char> segment) => int.Parse(segment, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);

    /// <summary>Converts a segment to <see cref="long"/>.</summary>
    /// <param name="segment">A segment that passed <see cref="IsLong"/>.</param>
    /// <returns>The value.</returns>
    public static long ToLong(ReadOnlySpan<char> segment) => long.Parse(segment, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);

    /// <summary>Converts a segment to <see cref="Guid"/>.</summary>
    /// <param name="segment">A segment that passed <see cref="IsGuid"/>.</param>
    /// <returns>The value.</returns>
    public static Guid ToGuid(ReadOnlySpan<char> segment) => Guid.Parse(segment);

    /// <summary>Converts a segment to <see cref="bool"/>.</summary>
    /// <param name="segment">A segment that passed <see cref="IsBool"/>.</param>
    /// <returns>The value.</returns>
    public static bool ToBool(ReadOnlySpan<char> segment) => bool.Parse(segment);

    /// <summary>Percent-decodes a segment into a string.</summary>
    /// <param name="segment">The raw segment.</param>
    /// <returns>The decoded text.</returns>
    public static string Decode(ReadOnlySpan<char> segment) =>
        segment.IndexOf('%') < 0 ? segment.ToString() : Uri.UnescapeDataString(segment.ToString());

    /// <summary>Tests a segment against <c>minlength(n)</c>.</summary>
    /// <param name="segment">The raw segment.</param>
    /// <param name="min">The minimum decoded length.</param>
    /// <returns><see langword="true"/> when long enough.</returns>
    public static bool MinLength(ReadOnlySpan<char> segment, int min) => Decode(segment).Length >= min;

    /// <summary>Tests a segment against <c>maxlength(n)</c>.</summary>
    /// <param name="segment">The raw segment.</param>
    /// <param name="max">The maximum decoded length.</param>
    /// <returns><see langword="true"/> when short enough.</returns>
    public static bool MaxLength(ReadOnlySpan<char> segment, int max) => Decode(segment).Length <= max;
}
