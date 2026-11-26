namespace Cloudflare.Workers.Internal;

/// <summary>Holds byte results of asynchronous entries until the host pulls them with <c>TakeResult</c> (DEC-71).</summary>
internal static class ResultStore
{
    private static readonly Dictionary<int, byte[]> s_results = [];
    private static int s_nextId;

    internal static int Count => s_results.Count;

    internal static int Put(byte[] bytes)
    {
        var id = ++s_nextId;
        s_results[id] = bytes;
        return id;
    }

    internal static byte[] Take(int id)
    {
        if (!s_results.Remove(id, out var bytes)) throw new InvalidOperationException($"No pending result {id}.");
        return bytes;
    }
}
