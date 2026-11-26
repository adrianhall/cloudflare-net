namespace Cloudflare.Workers.D1;

/// <summary>Marks a type whose row mapper the generator implements (spec §7.4). The type must be partial, public and non-generic.</summary>
[AttributeUsage(AttributeTargets.Class | AttributeTargets.Struct, AllowMultiple = false)]
public sealed class D1RowAttribute : Attribute
{
}

/// <summary>Names the result column of a mapped property. Without it the column is the snake_case of the property name (<c>AmountCents</c> maps to <c>amount_cents</c>).</summary>
/// <param name="name">The column name, or <see langword="null"/> to keep the snake_case default (for example to set <see cref="AsText"/> only).</param>
[AttributeUsage(AttributeTargets.Property | AttributeTargets.Parameter, AllowMultiple = false)]
public sealed class ColumnAttribute(string? name = null) : Attribute
{
    /// <summary>Gets the column name, or <see langword="null"/> for the default.</summary>
    public string? Name { get; } = name;

    /// <summary>Gets or sets a value indicating whether an enum property is stored as its member name (text) instead of its integer value (the default).</summary>
    public bool AsText { get; init; }
}

/// <summary>Maps a result row to <typeparamref name="TSelf"/>. Implemented by the generator for <c>[D1Row]</c> types; reflection-free.</summary>
/// <typeparam name="TSelf">The mapped type.</typeparam>
public interface IRowMapper<TSelf>
    where TSelf : IRowMapper<TSelf>
{
    /// <summary>Reads one row.</summary>
    /// <param name="reader">The row reader; column lookups by name are resolved once per result.</param>
    /// <returns>The mapped value.</returns>
    static abstract TSelf Map(ref D1RowReader reader);
}

/// <summary>The metadata D1 reports for a statement.</summary>
/// <param name="Duration">Execution time in milliseconds.</param>
/// <param name="Changes">Rows changed.</param>
/// <param name="LastRowId">The last inserted row id.</param>
/// <param name="ChangedDb">Whether the statement changed the database.</param>
/// <param name="SizeAfter">The database size in bytes after the statement.</param>
/// <param name="RowsRead">Rows read.</param>
/// <param name="RowsWritten">Rows written.</param>
/// <param name="ServedByRegion">The region that served the query, if reported.</param>
/// <param name="ServedByPrimary">Whether the primary served the query.</param>
public sealed record D1Meta(double Duration, int Changes, long LastRowId, bool ChangedDb, long SizeAfter, int RowsRead, int RowsWritten, string? ServedByRegion, bool ServedByPrimary);

/// <summary>The result of <see cref="D1Statement.RunAsync"/>.</summary>
/// <param name="Meta">The statement's metadata.</param>
public sealed record D1RunResult(D1Meta Meta)
{
    /// <summary>Gets the number of rows changed.</summary>
    public int Changes => Meta.Changes;

    /// <summary>Gets the last inserted row id.</summary>
    public long LastRowId => Meta.LastRowId;
}

/// <summary>The result of <see cref="D1Database.ExecAsync"/>.</summary>
/// <param name="Count">The number of statements executed.</param>
/// <param name="Duration">The execution time in milliseconds.</param>
public sealed record D1ExecResult(int Count, double Duration);

/// <summary>A typed result of <see cref="D1Statement.AllAsync{T}"/>.</summary>
/// <typeparam name="T">The mapped row type.</typeparam>
/// <param name="Results">The rows.</param>
/// <param name="Meta">The statement's metadata.</param>
public sealed record D1Result<T>(IReadOnlyList<T> Results, D1Meta Meta);

/// <summary>A raw result: column names (when requested) and values.</summary>
/// <param name="Columns">The column names, or <see langword="null"/> when not requested.</param>
/// <param name="Rows">The rows.</param>
/// <param name="Meta">The statement's metadata.</param>
public sealed record D1RawResult(IReadOnlyList<string>? Columns, IReadOnlyList<D1Value[]> Rows, D1Meta Meta);

/// <summary>One statement's result of a batch.</summary>
public sealed class D1Result
{
    internal D1Result(D1ResultData data) => Data = data;

    internal D1ResultData Data { get; }

    /// <summary>Gets the statement's metadata.</summary>
    public D1Meta Meta => Data.Meta;

    /// <summary>Gets the column names (empty when the statement returned no rows).</summary>
    public IReadOnlyList<string> Columns => Data.Columns;

    /// <summary>Gets the number of rows.</summary>
    public int RowCount => Data.RowCount;

    /// <summary>Maps the rows with the generated mapper of <typeparamref name="T"/>.</summary>
    /// <typeparam name="T">The mapped row type.</typeparam>
    /// <returns>The rows.</returns>
    public IReadOnlyList<T> Map<T>()
        where T : IRowMapper<T> => Data.MapAll<T>();
}

/// <summary>A D1 failure. Messages never contain bound values.</summary>
public sealed class D1Exception : HostException
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="message">The message.</param>
    /// <param name="statementIndex">The zero-based index of the failing statement within the batch, or -1 when unknown.</param>
    public D1Exception(string message, int statementIndex = -1)
        : base(message) => StatementIndex = statementIndex;

    /// <summary>Gets the zero-based index of the failing statement within the batch, or -1 when it is not known.</summary>
    public int StatementIndex { get; }
}
