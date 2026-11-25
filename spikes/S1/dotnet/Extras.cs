using System.Runtime.InteropServices.JavaScript;

#if S1_JSON || S1_ALL
using System.Text.Json;
using System.Text.Json.Serialization;

public record Point(int X, int Y);

[JsonSerializable(typeof(Point))]
public partial class ExtrasJsonContext : JsonSerializerContext { }
#endif

/// <summary>Size-cost probes (chunk C): each S1Extra family references one API group so the trimmer keeps it.</summary>
public static partial class Extras
{
    [JSExport]
    public static string Run()
    {
        var sb = new System.Text.StringBuilder();
#if S1_HTTP || S1_ALL
        sb.Append(System.Net.HttpStatusCode.NotFound).Append(' ').Append((int)System.Net.HttpStatusCode.NotFound).Append(';');
#endif
#if S1_URI || S1_ALL
        var u = new Uri("https://example.com:8080/a/b?x=1#f");
        sb.Append(u.Host).Append(':').Append(u.Port).Append(u.AbsolutePath).Append(u.Query).Append(';');
#endif
#if S1_JSON || S1_ALL
        sb.Append(JsonSerializer.Serialize(new Point(1, 2), ExtrasJsonContext.Default.Point)).Append(';');
#endif
#if S1_COLLECTIONS || S1_ALL
        var stack = new Stack<int>(); stack.Push(1); stack.Push(2);
        var q = new Queue<string>(); q.Enqueue("a");
        var set = new SortedSet<int> { 3, 1, 2 };
        var list = new LinkedList<int>(); list.AddLast(5);
        sb.Append(stack.Pop()).Append(q.Dequeue()).Append(set.Min).Append(list.First!.Value).Append(';');
#endif
#if S1_LINQ || S1_ALL
        var data = Enumerable.Range(1, 20).ToArray();
        sb.Append(data.Where(i => i % 2 == 0).Select(i => i * i).Sum())
          .Append(string.Join(",", data.GroupBy(i => i % 3).OrderBy(g => g.Key).Select(g => g.Count())))
          .Append(';');
#endif
        return sb.ToString();
    }
}
