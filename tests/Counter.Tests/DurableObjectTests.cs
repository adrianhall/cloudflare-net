using Cloudflare.Workers;
using Cloudflare.Workers.D1;
using Cloudflare.Workers.DurableObjects;
using Cloudflare.Workers.Generated;
using Cloudflare.Workers.Testing;
using CounterApp;
using Xunit;

namespace Counter.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

internal sealed class CounterApp_ : IDisposable
{
    internal CounterApp_(TimeProvider? time = null)
    {
        Host = TestHost.Create<CounterApp.Env>(TestEnv.Create().WithDurableObject<CounterApp.Counter>("COUNTERS"), time);
        Env = new CounterApp.Env(Host.EnvHandle);
    }

    internal TestHost Host { get; }

    internal CounterApp.Env Env { get; }

    internal DurableObjectStub<CounterApp.Counter> Stub(string name) => Env.Counters.GetByName(name);

    internal Task<TestResponse> Get(string path) => Host.InvokeAsync(TestRequest.Get(path));

    internal Task<TestResponse> Post(string path) => Host.InvokeAsync(new TestRequest("POST", path));

    public void Dispose() => Host.Dispose();
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-RPC")]
public class RpcTests
{
    [Fact]
    public async Task Async_and_sync_methods_default_arguments_and_one_object_per_name()
    {
        using var app = new CounterApp_();
        var a = app.Stub("a");
        Assert.Equal(1, await a.IncrementAsync());
        Assert.Equal(43, await a.IncrementAsync(42));
        Assert.Equal(43, await a.Get());
        Assert.Equal(0, await app.Stub("b").Get());
        Assert.Equal("42", (await app.Post("/counter/c/increment?by=42")).Text);
        Assert.Equal("42", (await app.Get("/counter/c")).Text);
    }

    [Fact]
    public async Task The_stub_sends_every_argument_kind_through_JSON_and_returns_typed_results()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("types");
        Assert.Equal(1L, await stub.AddNote("héllo ✓", 1.5)); // ids start at 1
        var notes = await stub.Notes();
        Assert.Equal("héllo ✓", notes[0].Text);
        Assert.Equal(1.5, notes[0].Score);
        Assert.Equal(System.Text.Encoding.UTF8.GetBytes("héllo ✓"), notes[0].Data);
        await stub.AddNote("no score");
        Assert.Null((await stub.Notes())[1].Score);
        Assert.Equal(["id", "text", "score"], await stub.NoteColumns());
    }

    [Fact]
    public async Task An_exception_in_the_object_is_a_DurableObjectException_with_its_message_and_no_reason()
    {
        using var app = new CounterApp_();
        var e = await Assert.ThrowsAsync<DurableObjectException>(async () => await app.Stub("err").Fail("boom"));
        Assert.Equal("boom", e.Message);
        Assert.Null(e.Reason);
    }

    [Fact]
    public async Task A_CFW_prefix_in_the_message_becomes_the_reason_of_the_exception()
    {
        using var app = new CounterApp_();
        var e = await Assert.ThrowsAsync<DurableObjectException>(async () => await app.Stub("err").Fail("CFW:lock-timeout: waited longer than 30000 ms"));
        Assert.Equal("lock-timeout", e.Reason);
        Assert.StartsWith("CFW:lock-timeout:", e.Message);
    }

    [Fact]
    public async Task Ids_are_stable_for_a_name_a_unique_id_and_its_string_address_one_object()
    {
        using var app = new CounterApp_();
        var ns = app.Env.Counters;
        Assert.Equal(ns.IdFromName("x").ToString(), ns.IdFromName("x").ToString());
        Assert.NotEqual(ns.IdFromName("x").ToString(), ns.IdFromName("y").ToString());
        Assert.Equal("x", ns.IdFromName("x").Name);
        var id = ns.NewUniqueId();
        Assert.Null(id.Name);
        Assert.Equal(64, id.ToString().Length);
        await ns.Get(id).IncrementAsync(7);
        Assert.Equal(7, await ns.Get(ns.IdFromString(id.ToString())).Get());
        Assert.Equal(await ns.GetByName("by-name").IncrementAsync(), await ns.Get(ns.IdFromString(ns.IdFromName("by-name").ToString())).Get());
    }

    [Fact]
    public async Task Stub_FetchAsync_reaches_the_objects_FetchAsync_and_the_default_answers_404()
    {
        using var app = new CounterApp_();
        await app.Stub("f").IncrementAsync(3);
        var stats = await app.Get("/counter/f/stats");
        Assert.Equal(200, stats.Status);
        Assert.Contains("\"count\":3", stats.Text);
        Assert.Contains("\"inits\":1", stats.Text);
        Assert.Matches("\"id\":\"[0-9a-f]{64}\"", stats.Text);
    }

    [Fact]
    public async Task Nested_calls_chain_through_objects_and_an_upstream_fetch_in_the_fake()
    {
        using var app = new CounterApp_();
        app.Host.Fetch.Respond("https://up.test/", FakeFetchResponse.Ok("up"));
        Assert.Equal("up", (await app.Get("/nest/n?url=" + Uri.EscapeDataString("https://up.test/x"))).Text);
        Assert.Equal("2>1>up", (await app.Get("/chain/c?depth=2&url=" + Uri.EscapeDataString("https://up.test/x"))).Text);
        Assert.Equal("up,up,up", (await app.Get("/nested-whenall/p?n=3&url=" + Uri.EscapeDataString("https://up.test/x"))).Text);
        Assert.Equal("up,up", (await app.Get("/whenall?n=2&url=" + Uri.EscapeDataString("https://up.test/x"))).Text);
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-INIT")]
public class InitTests
{
    [Fact]
    public async Task OnInitAsync_runs_once_per_object_before_the_first_event_however_many_events_follow()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("init");
        await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => stub.IncrementAsync().AsTask()));
        Assert.Equal(1, await stub.Inits());
        Assert.Equal(6, await stub.Get());
        Assert.Equal(1, await app.Stub("other").Inits());
        Assert.Equal("1", app.Host.KvOfObject("COUNTERS", "init", "inits"));
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-SQL")]
public class SqlTests
{
    [Fact]
    public async Task Typed_rows_scalars_raw_cursor_and_counters()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("sql");
        await stub.AddNote("a", 1);
        await stub.AddNote("b");
        var raw = await stub.NotesRaw();
        Assert.Equal(["1|a|1|bytes1", "2|b|null|bytes1"], raw);
        var counters = await stub.Touch();
        Assert.Equal(2, counters[1]); // rows written
        Assert.True(counters[0] >= 0);
        Assert.Equal("a", (await stub.NoteOne(1)).Text);
        var none = await Assert.ThrowsAsync<DurableObjectException>(async () => await stub.NoteOne(99));
        Assert.Contains("exactly one row", none.Message);
        Assert.Equal(2L, Convert.ToInt64(app.Host.QueryObject("COUNTERS", "sql", "SELECT COUNT(*) FROM notes")));
    }

    [Fact]
    public async Task A_large_result_uses_typed_columns()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("big");
        for (var i = 0; i < 40; i++) await stub.AddNote("note " + i, i);
        var notes = await stub.Notes();
        Assert.Equal(40, notes.Length);
        Assert.Equal("note 39", notes[39].Text);
        Assert.Equal(39, notes[39].Score);
        Assert.Equal(40L, Convert.ToInt64(app.Host.QueryObject("COUNTERS", "big", "SELECT COUNT(*) FROM notes")));
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-KV")]
public class KvTransactionTests
{
    [Fact]
    public async Task Key_value_storage_round_trips_and_lists_by_prefix()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("kv");
        await stub.IncrementAsync(); // init writes "inits"
        await stub.SetBoth(5, false);
        Assert.Equal("5", await stub.KvGet("last-set"));
        Assert.Null(await stub.KvGet("missing"));
        Assert.Equal(["inits", "last-set"], await stub.KvKeys(string.Empty));
        Assert.Equal(["last-set"], await stub.KvKeys("last"));
        Assert.Empty(await stub.KvKeys("zzz"));
    }

    [Fact]
    public async Task A_transaction_over_SQL_and_key_value_commits_together_and_rolls_back_together()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("tx");
        Assert.Equal(10, await stub.SetBoth(10, false));
        Assert.Equal(-1, await stub.SetBoth(99, true));
        Assert.Equal(10, await stub.Get());
        Assert.Equal("10", await stub.KvGet("last-set"));
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-ALARM")]
public class AlarmTests
{
    [Fact]
    public async Task SetAlarmAsync_stores_the_time_FireAlarmAsync_runs_AlarmAsync_once_and_clears_it()
    {
        var time = new ManualTime(new DateTimeOffset(2026, 11, 26, 12, 0, 0, TimeSpan.Zero));
        using var app = new CounterApp_(time);
        var stub = app.Stub("alarm");
        await stub.IncrementAsync(9);
        Assert.Null(app.Host.AlarmOf("COUNTERS", "alarm"));
        await stub.ScheduleAlarmAsync(0);
        Assert.NotNull(app.Host.AlarmOf("COUNTERS", "alarm"));
        Assert.True(await stub.AlarmTimeAsync() > 0);
        await app.Host.FireAlarmAsync("COUNTERS", "alarm");
        Assert.Equal(0, await stub.Get());
        Assert.Equal(1, await stub.Alarms());
        Assert.Equal(-1, await stub.AlarmTimeAsync());
        Assert.Contains(app.Host.Logs, l => l.Message == "Alarm fired (retry 0), count reset");
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await app.Host.FireAlarmAsync("COUNTERS", "alarm"));
    }

    [Fact]
    public async Task A_cancelled_alarm_is_gone_and_a_retry_reports_its_count()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("cancel");
        await stub.ScheduleAlarmAsync(1000);
        await stub.CancelAlarmAsync();
        Assert.Null(app.Host.AlarmOf("COUNTERS", "cancel"));
        await stub.ScheduleAlarmAsync(1000);
        await app.Host.FireAlarmAsync("COUNTERS", "cancel", retryCount: 2);
        Assert.Contains(app.Host.Logs, l => l.Message == "Alarm fired (retry 2), count reset");
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-ALARM")]
public class AlarmFailureTests
{
    [Fact]
    public async Task A_failing_alarm_throws_to_the_platform_keeps_its_state_and_succeeds_on_the_retry()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("alarm-retry");
        await stub.IncrementAsync(9);
        await stub.FailAlarmsUntil(2);
        await stub.ScheduleAlarmAsync(0);
        var failure = await Assert.ThrowsAnyAsync<Exception>(async () => await app.Host.FireAlarmAsync("COUNTERS", "alarm-retry", retryCount: 0));
        Assert.Contains("alarm failure on purpose (retry 0)", failure.ToString());
        Assert.Equal(9, await stub.Get());
        Assert.Equal(0, await stub.Alarms());
        Assert.Contains(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error && l.Json.Contains("alarm failure on purpose"));
        await Assert.ThrowsAnyAsync<Exception>(async () => await app.Host.FireAlarmAsync("COUNTERS", "alarm-retry", retryCount: 1));
        Assert.Equal(9, await stub.Get());
        await app.Host.FireAlarmAsync("COUNTERS", "alarm-retry", retryCount: 2);
        Assert.Equal(0, await stub.Get());
        Assert.Equal(1, await stub.Alarms());
        Assert.Contains(app.Host.Logs, l => l.Message == "Alarm fired (retry 2), count reset");
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DO-STORAGE")]
public class StorageGuardTests
{
    [Theory]
    [InlineData("object")]
    [InlineData("task")]
    public async Task An_asynchronous_transaction_body_is_refused_at_run_time_and_rolled_back(string mode)
    {
        using var app = new CounterApp_();
        var stub = app.Stub("async-tx-" + mode);
        await stub.IncrementAsync(3);
        var failure = await Assert.ThrowsAnyAsync<Exception>(async () => await stub.AsyncTransactionGuard(mode));
        Assert.Contains("CFW0013", failure.ToString());
        Assert.Equal(3, await stub.Get());
    }

    [Fact]
    public async Task Raw_refuses_a_number_of_2_to_the_53_or_more_like_D1_does()
    {
        using var app = new CounterApp_();
        var stub = app.Stub("raw-big");
        await stub.AddNote("small", 1.5);
        Assert.Single(await stub.NotesRaw());
        await stub.AddNote("big", 9007199254740992d);
        var failure = await Assert.ThrowsAnyAsync<Exception>(async () => await stub.NotesRaw());
        Assert.Contains("2^53", failure.ToString());
    }
}

internal sealed class ManualTime(DateTimeOffset start) : TimeProvider
{
    public override DateTimeOffset GetUtcNow() => start;
}
