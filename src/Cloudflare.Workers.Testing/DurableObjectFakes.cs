using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Testing;

/// <summary>
/// The state a fake host keeps for one Durable Object: SQLite storage on <see cref="D1Fake"/>, ordered key-value storage, and the alarm. Known differences from the
/// platform: no input/output gates (events of one object are not serialised by the fake: tests run one event at a time), no eviction or hibernation, ids are SHA-256 of
/// the name (the platform's are opaque), alarms fire only when a test calls <see cref="TestHost.FireAlarmAsync"/>, and nothing models the call lock or lending (WT-ASYNC-NEST
/// covers those under <c>cf dev</c>).
/// </summary>
internal sealed class FakeObjectState : IDisposable
{
    internal FakeObjectState(int handle, string idHex)
    {
        Handle = handle;
        IdHex = idHex;
    }

    internal int Handle { get; }

    internal string IdHex { get; }

    internal D1Fake Sql { get; } = new();

    internal SortedDictionary<string, string> Kv { get; private set; } = new(StringComparer.Ordinal);

    internal double Alarm { get; set; } = -1;

    internal int ObjectHandle { get; set; }

    internal int RetryCount { get; set; }

    internal void Transaction(Action body)
    {
        var snapshot = new SortedDictionary<string, string>(Kv, StringComparer.Ordinal);
        try
        {
            Sql.TransactionSync(body);
        }
        catch
        {
            Kv = snapshot;
            throw;
        }
    }

    internal string KvList(string? prefix, int limit)
    {
        var entries = Kv.Where(e => prefix is null || e.Key.StartsWith(prefix, StringComparison.Ordinal)).Take(limit < 0 ? int.MaxValue : limit);
        return JsonSerializer.Serialize(entries.Select(e => new[] { e.Key, e.Value }));
    }

    public void Dispose() => Sql.Dispose();

    internal static string HexOfName(string name) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(name))).ToLowerInvariant();
}
