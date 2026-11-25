// The three payload shapes shared by every strategy. Plain property bags: no attributes, so the model does not
// reference System.Text.Json (each strategy brings its own mapping). JSON names are snake_case
// (Row.CreatedAt -> "created_at"); property order is the JSON order.

/// <summary>One D1-style row: 8 mixed columns (int, string, string, double, bool, string, nullable string, int).</summary>
public sealed class Row
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
    public string Email { get; set; } = "";
    public double Score { get; set; }
    public bool Active { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? Note { get; set; }
    public int Qty { get; set; }
}

public sealed class User
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
}

/// <summary>About 300 bytes of JSON: a small request payload.</summary>
public sealed class SmallRequest
{
    public int Id { get; set; }
    public string Method { get; set; } = "";
    public string Path { get; set; } = "";
    public User User { get; set; } = new();
    public string[] Tags { get; set; } = [];
    public double Ratio { get; set; }
    public bool Debug { get; set; }
    public string? Note { get; set; }
}

public sealed class D1Meta
{
    public double Duration { get; set; }
    public int RowsRead { get; set; }
    public int RowsWritten { get; set; }
    public string ServedBy { get; set; } = "";
}

/// <summary>D1 `all()` shape: {"results":[{row}...],"meta":{...}}. Also used for the 1 MiB step output.</summary>
public sealed class D1Result
{
    public Row[] Results { get; set; } = [];
    public D1Meta Meta { get; set; } = new();
}

public enum Pay { Small = 0, D1 = 1, Step = 2, Raw = 3 }

/// <summary>Order-independent checksums: every strategy must produce the same value for the same payload,
/// and the JS side computes the expected value from JSON.parse (correctness check).</summary>
public static class Check
{
    public static double Sum(SmallRequest r) =>
        r.Id + r.Method.Length + r.Path.Length + r.User.Id + r.User.Name.Length + r.Tags.Length
        + Math.Round(r.Ratio * 1000, MidpointRounding.AwayFromZero) + (r.Debug ? 1 : 0) + (r.Note?.Length ?? 0);

    public static double Sum(D1Result d)
    {
        double s = d.Results.Length + d.Meta.RowsRead + d.Meta.RowsWritten + d.Meta.ServedBy.Length + Math.Round(d.Meta.Duration * 1000, MidpointRounding.AwayFromZero);
        foreach (Row r in d.Results)
            s += r.Id + r.Name.Length + r.Email.Length + Math.Round(r.Score * 100, MidpointRounding.AwayFromZero) + (r.Active ? 1 : 0) + r.CreatedAt.Length + (r.Note?.Length ?? 0) + r.Qty;
        return s;
    }
}
