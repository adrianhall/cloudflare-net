using System.Globalization;
using System.Text;

namespace Cloudflare.Workers.D1;

internal enum D1CellKind : byte
{
    Null,
    Number,
    Text,
    Blob,
}

/// <summary>One decoded result cell. JSON numbers are doubles; integers beyond 2^53 are rejected when mapped (DEC-27).</summary>
internal readonly struct D1Cell
{
    internal D1Cell(D1CellKind kind, double number = 0, object? reference = null)
    {
        Kind = kind;
        Number = number;
        Reference = reference;
    }

    internal D1CellKind Kind { get; }

    internal double Number { get; }

    internal object? Reference { get; }

    internal static D1Cell Null => default;

    internal static D1Cell OfNumber(double value) => new(D1CellKind.Number, value);

    internal static D1Cell OfText(string text) => new(D1CellKind.Text, 0, text);

    internal static D1Cell OfBlob(byte[] bytes) => new(D1CellKind.Blob, 0, bytes);

    internal D1Value ToValue() => Kind switch
    {
        D1CellKind.Number => D1Value.FromNumber(Number),
        D1CellKind.Text => D1Value.FromText((string)Reference!),
        D1CellKind.Blob => D1Value.FromBlob((byte[])Reference!),
        _ => D1Value.Null,
    };
}

/// <summary>A decoded statement result in row-major form.</summary>
internal sealed class D1ResultData
{
    internal D1ResultData(string[] columns, int rowCount, D1Cell[] cells, D1Meta meta)
    {
        Columns = columns;
        RowCount = rowCount;
        Cells = cells;
        Meta = meta;
    }

    internal string[] Columns { get; }

    internal int RowCount { get; }

    internal D1Cell[] Cells { get; }

    internal D1Meta Meta { get; }

    internal List<T> MapAll<T>()
        where T : IRowMapper<T>
    {
        var list = new List<T>(RowCount);
        var reader = new D1RowReader(this);
        for (var row = 0; row < RowCount; row++)
        {
            reader.MoveTo(row);
            list.Add(T.Map(ref reader));
        }

        return list;
    }
}

/// <summary>Reads one row of a result for a generated mapper. Column lookups by name are resolved once per result: the mapper reads its columns in a fixed order, so the reader remembers each call's ordinal.</summary>
public ref struct D1RowReader
{
    private readonly D1ResultData _data;
    private int[] _slots;
    private int _row;
    private int _slot;

    internal D1RowReader(D1ResultData data)
    {
        _data = data;
        _slots = new int[16];
        Array.Fill(_slots, -1);
        _row = 0;
        _slot = 0;
    }

    internal void MoveTo(int row)
    {
        _row = row;
        _slot = 0;
    }

    /// <summary>Tests whether a column is SQL NULL in this row.</summary>
    /// <param name="column">The column name.</param>
    /// <returns><see langword="true"/> for NULL.</returns>
    public bool IsNull(string column) => Cell(column).Kind == D1CellKind.Null;

    /// <summary>Reads an integer column.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    /// <exception cref="D1Exception">The column is NULL, not an integer, or 2^53 or more in magnitude (DEC-27).</exception>
    public long GetInt64(string column) => ToInt64(Cell(column), column);

    /// <summary>Reads an integer column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public long? GetInt64OrNull(string column) => Cell(column) is { Kind: not D1CellKind.Null } c ? ToInt64(c, column) : null;

    /// <summary>Reads a 32-bit integer column.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    /// <exception cref="D1Exception">The column is NULL, not an integer, or outside the range of <see cref="int"/>.</exception>
    public int GetInt32(string column) => ToInt32(GetInt64(column), column);

    /// <summary>Reads a 32-bit integer column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    /// <exception cref="D1Exception">The column is not an integer, or outside the range of <see cref="int"/>.</exception>
    public int? GetInt32OrNull(string column) => GetInt64OrNull(column) is { } v ? ToInt32(v, column) : null;

    private static int ToInt32(long value, string column) =>
        value is >= int.MinValue and <= int.MaxValue ? (int)value : throw new D1Exception($"Column '{column}' holds {value}, which does not fit in a 32-bit integer.");

    /// <summary>Reads a floating-point column.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    public double GetDouble(string column) => ToDouble(Cell(column), column);

    /// <summary>Reads a floating-point column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public double? GetDoubleOrNull(string column) => Cell(column) is { Kind: not D1CellKind.Null } c ? ToDouble(c, column) : null;

    /// <summary>Reads a boolean column (0 is false, anything else true).</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    public bool GetBoolean(string column) => ToDouble(Cell(column), column) != 0;

    /// <summary>Reads a boolean column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public bool? GetBooleanOrNull(string column) => Cell(column) is { Kind: not D1CellKind.Null } c ? ToDouble(c, column) != 0 : null;

    /// <summary>Reads a text column.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    public string GetString(string column) => GetStringOrNull(column) ?? throw NullColumn(column);

    /// <summary>Reads a text column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public string? GetStringOrNull(string column)
    {
        var c = Cell(column);
        return c.Kind switch
        {
            D1CellKind.Null => null,
            D1CellKind.Text => (string)c.Reference!,
            D1CellKind.Number => c.Number.ToString("R", CultureInfo.InvariantCulture),
            _ => throw new D1Exception($"Column '{column}' is a blob, not text."),
        };
    }

    /// <summary>Reads a blob column.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The bytes.</returns>
    public byte[] GetBytes(string column) => GetBytesOrNull(column) ?? throw NullColumn(column);

    /// <summary>Reads a blob column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The bytes or <see langword="null"/>.</returns>
    public byte[]? GetBytesOrNull(string column)
    {
        var c = Cell(column);
        return c.Kind switch
        {
            D1CellKind.Null => null,
            D1CellKind.Blob => (byte[])c.Reference!,
            _ => throw new D1Exception($"Column '{column}' is not a blob."),
        };
    }

    /// <summary>Reads a timestamp column stored as ISO 8601 text. Text without an offset (for example SQLite's <c>CURRENT_TIMESTAMP</c>) is read as UTC.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    public DateTimeOffset GetDateTimeOffset(string column) => ParseTimestamp(GetString(column), column);

    /// <summary>Reads a timestamp column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public DateTimeOffset? GetDateTimeOffsetOrNull(string column) => GetStringOrNull(column) is { } text ? ParseTimestamp(text, column) : null;

    /// <summary>Reads a GUID column stored as text.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value.</returns>
    public Guid GetGuid(string column) => ParseGuid(GetString(column), column);

    /// <summary>Reads a GUID column that may be NULL.</summary>
    /// <param name="column">The column name.</param>
    /// <returns>The value or <see langword="null"/>.</returns>
    public Guid? GetGuidOrNull(string column) => GetStringOrNull(column) is { } text ? ParseGuid(text, column) : null;

    internal D1Cell CellAt(int ordinal) => _data.Cells[(_row * _data.Columns.Length) + ordinal];

    private D1Cell Cell(string column)
    {
        if (_slot >= _slots.Length)
        {
            var bigger = new int[_slots.Length * 2];
            Array.Fill(bigger, -1);
            _slots.CopyTo(bigger, 0);
            _slots = bigger;
        }

        var ordinal = _slots[_slot];
        if (ordinal < 0 || ordinal >= _data.Columns.Length || _data.Columns[ordinal] != column)
        {
            ordinal = Array.IndexOf(_data.Columns, column);
            if (ordinal < 0) throw new D1Exception($"The result has no column '{column}' (columns: {string.Join(", ", _data.Columns)}).");
            _slots[_slot] = ordinal;
        }

        _slot++;
        return CellAt(ordinal);
    }

    private static long ToInt64(D1Cell c, string column)
    {
        if (c.Kind == D1CellKind.Null) throw NullColumn(column);
        if (c.Kind != D1CellKind.Number) throw new D1Exception($"Column '{column}' is not a number.");
        var v = c.Number;
        // 2^53 itself cannot be told apart from a larger integer that JavaScript rounded to it, so it is rejected as well (DEC-27).
        if (v != Math.Floor(v)) throw new D1Exception($"Column '{column}' is not an integer.");
        if (Math.Abs(v) >= D1Value.MaxSafeInteger) throw new D1Exception($"Column '{column}' holds an integer of 2^53 or more, which cannot cross the JavaScript boundary exactly (DEC-27). Store large ids as TEXT, or select CAST(x AS TEXT).");
        return (long)v;
    }

    private static double ToDouble(D1Cell c, string column)
    {
        if (c.Kind == D1CellKind.Null) throw NullColumn(column);
        return c.Kind == D1CellKind.Number ? c.Number : throw new D1Exception($"Column '{column}' is not a number.");
    }

    private static D1Exception NullColumn(string column) => new($"Column '{column}' is NULL but the mapped value is not nullable.");

    private static DateTimeOffset ParseTimestamp(string text, string column) =>
        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var value)
            ? value
            : throw new D1Exception($"Column '{column}' is not an ISO 8601 timestamp.");

    private static Guid ParseGuid(string text, string column) =>
        Guid.TryParse(text, out var value) ? value : throw new D1Exception($"Column '{column}' is not a GUID.");
}
