/// <summary>Column order of the DEC-13 raw/array result form ("columns" then "rows" of arrays).</summary>
public static class RawCol
{
    public static readonly string[] Names = ["id", "name", "email", "score", "active", "created_at", "note", "qty"];

    public static int Index(string name) => Array.IndexOf(Names, name);
}
