using System.Globalization;

namespace Cloudflare.Workers.D1;

/// <summary>The kind of a <see cref="D1Value"/>.</summary>
public enum D1ValueKind
{
    /// <summary>SQL NULL.</summary>
    Null,

    /// <summary>An integer (at most 2^53 in magnitude: D1 numbers pass through JavaScript doubles, DEC-27).</summary>
    Integer,

    /// <summary>A floating-point number.</summary>
    Real,

    /// <summary>Text.</summary>
    Text,

    /// <summary>A blob.</summary>
    Blob,
}

/// <summary>A value bound to a D1 statement or read from a raw result.</summary>
/// <remarks>
/// There is no implicit conversion from the <see langword="null"/> literal (it would be ambiguous between <see cref="string"/> and
/// <see cref="byte"/> arrays); use <see cref="Null"/>. A <c>string?</c> or <c>byte[]?</c> variable that holds null converts to <see cref="Null"/>.
/// </remarks>
public readonly record struct D1Value
{
    /// <summary>The largest integer magnitude that survives the trip through a JavaScript double.</summary>
    internal const long MaxSafeInteger = 1L << 53;

    private readonly long _integer;
    private readonly double _real;
    private readonly string? _text;
    private readonly byte[]? _blob;

    private D1Value(D1ValueKind kind, long integer = 0, double real = 0, string? text = null, byte[]? blob = null)
    {
        Kind = kind;
        _integer = integer;
        _real = real;
        _text = text;
        _blob = blob;
    }

    /// <summary>Gets SQL NULL.</summary>
    public static D1Value Null => default;

    /// <summary>Gets the kind of the value.</summary>
    public D1ValueKind Kind { get; }

    /// <summary>Converts an integer. Magnitudes of 2^53 and more cannot cross the JavaScript boundary exactly and are rejected.</summary>
    /// <param name="value">The integer.</param>
    /// <exception cref="ArgumentOutOfRangeException">The magnitude is 2^53 or more; store such values as TEXT.</exception>
    public static implicit operator D1Value(long value)
    {
        if (value <= -MaxSafeInteger || value >= MaxSafeInteger)
        {
            throw new ArgumentOutOfRangeException(nameof(value), "Integers of 2^53 or more cannot be bound exactly (D1 numbers pass through JavaScript doubles); store the value as TEXT.");
        }

        return new(D1ValueKind.Integer, integer: value);
    }

    /// <summary>Converts an integer.</summary>
    /// <param name="value">The integer.</param>
    public static implicit operator D1Value(int value) => new(D1ValueKind.Integer, integer: value);

    /// <summary>Converts a floating-point number.</summary>
    /// <param name="value">The number.</param>
    public static implicit operator D1Value(double value) => new(D1ValueKind.Real, real: value);

    /// <summary>Converts text; null becomes SQL NULL.</summary>
    /// <param name="value">The text.</param>
    public static implicit operator D1Value(string? value) => value is null ? default : new(D1ValueKind.Text, text: value);

    /// <summary>Converts a boolean to 1 or 0.</summary>
    /// <param name="value">The boolean.</param>
    public static implicit operator D1Value(bool value) => new(D1ValueKind.Integer, integer: value ? 1 : 0);

    /// <summary>Converts bytes to a blob; null becomes SQL NULL.</summary>
    /// <param name="value">The bytes.</param>
    public static implicit operator D1Value(byte[]? value) => value is null ? default : new(D1ValueKind.Blob, blob: value);

    /// <summary>Converts a timestamp to ISO 8601 text (round-trip format).</summary>
    /// <param name="value">The timestamp.</param>
    public static implicit operator D1Value(DateTimeOffset value) => new(D1ValueKind.Text, text: value.ToString("o", CultureInfo.InvariantCulture));

    /// <summary>Converts a GUID to its lower-case hyphenated text.</summary>
    /// <param name="value">The GUID.</param>
    public static implicit operator D1Value(Guid value) => new(D1ValueKind.Text, text: value.ToString("D", CultureInfo.InvariantCulture));

    /// <summary>Gets the integer value.</summary>
    /// <returns>The integer.</returns>
    /// <exception cref="InvalidOperationException">The value is not an integer.</exception>
    public long AsInt64() => Kind == D1ValueKind.Integer ? _integer : throw new InvalidOperationException($"The value is {Kind}, not an integer.");

    /// <summary>Gets the numeric value as a double (integers convert).</summary>
    /// <returns>The number.</returns>
    /// <exception cref="InvalidOperationException">The value is not numeric.</exception>
    public double AsDouble() => Kind switch
    {
        D1ValueKind.Integer => _integer,
        D1ValueKind.Real => _real,
        _ => throw new InvalidOperationException($"The value is {Kind}, not a number."),
    };

    /// <summary>Gets the text value.</summary>
    /// <returns>The text.</returns>
    /// <exception cref="InvalidOperationException">The value is not text.</exception>
    public string AsString() => Kind == D1ValueKind.Text ? _text! : throw new InvalidOperationException($"The value is {Kind}, not text.");

    /// <summary>Gets the blob value.</summary>
    /// <returns>The bytes.</returns>
    /// <exception cref="InvalidOperationException">The value is not a blob.</exception>
    public byte[] AsBytes() => Kind == D1ValueKind.Blob ? _blob! : throw new InvalidOperationException($"The value is {Kind}, not a blob.");

    internal static D1Value FromNumber(double number) =>
        number == Math.Floor(number) && Math.Abs(number) < MaxSafeInteger ? new(D1ValueKind.Integer, integer: (long)number) : new(D1ValueKind.Real, real: number);

    internal static D1Value FromText(string text) => new(D1ValueKind.Text, text: text);

    internal static D1Value FromBlob(byte[] blob) => new(D1ValueKind.Blob, blob: blob);

    /// <summary>Returns a short description that never includes the value (statements are logged, values must not leak).</summary>
    /// <returns>The kind name.</returns>
    public override string ToString() => $"D1Value({Kind})";
}
