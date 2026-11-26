using System.Text;
using Cloudflare.Workers;
using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Generated;
using Xunit;

namespace Jobs.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-QUEUE")]
public class QueueProducerTests
{
    [Fact]
    public async Task SendAsync_sends_the_message_as_JSON_with_the_delay()
    {
        using var app = new JobsApp();
        await app.Env.Jobs.SendAsync(new Job(1, "a"));
        await app.Env.Jobs.SendAsync(new Job(2, "b"), new QueueSendOptions { Delay = TimeSpan.FromMinutes(5) });
        Assert.Equal(["{\"id\":1,\"text\":\"a\"}", "{\"id\":2,\"text\":\"b\"}"], app.Jobs.Sent.Select(m => m.BodyJson));
        Assert.Equal([null, TimeSpan.FromMinutes(5)], app.Jobs.Sent.Select(m => m.Delay));
    }

    [Fact]
    public async Task SendBatchAsync_sends_up_to_100_messages_in_one_call()
    {
        using var app = new JobsApp();
        await app.Env.Jobs.SendBatchAsync(Enumerable.Range(1, 100).Select(i => new Job(i, "x")), new QueueSendOptions { Delay = TimeSpan.FromSeconds(30) });
        Assert.Equal(1, app.Jobs.Calls);
        Assert.Equal(100, app.Jobs.Sent.Count);
        Assert.Equal("{\"id\":100,\"text\":\"x\"}", app.Jobs.Sent[^1].BodyJson);
        Assert.All(app.Jobs.Sent, m => Assert.Equal(TimeSpan.FromSeconds(30), m.Delay));
    }

    [Fact]
    public async Task Limits_are_enforced_client_side_before_the_host_is_called()
    {
        using var app = new JobsApp();
        var jobs = app.Env.Jobs;
        // 128,000 bytes including ~100 bytes of metadata: the largest body is 127,900 bytes of JSON.
        var overhead = Encoding.UTF8.GetByteCount("{\"id\":1,\"text\":\"\"}");
        await jobs.SendAsync(new Job(1, new string('x', QueueProducer<Job>.MaxMessageBytes - QueueProducer<Job>.MetadataBytes - overhead)));
        Assert.Equal(1, app.Jobs.Calls);
        var tooBig = await Assert.ThrowsAsync<ArgumentException>(async () => await jobs.SendAsync(new Job(1, new string('x', QueueProducer<Job>.MaxMessageBytes - QueueProducer<Job>.MetadataBytes - overhead + 1))));
        Assert.Contains("128000", tooBig.Message);
        await Assert.ThrowsAsync<ArgumentException>(async () => await jobs.SendBatchAsync(Enumerable.Range(1, 101).Select(i => new Job(i, "x"))));
        await Assert.ThrowsAsync<ArgumentException>(async () => await jobs.SendBatchAsync(Array.Empty<Job>()));
        // Three messages of ~100,000 bytes are each fine and together over 256,000.
        var big = new string('x', 100_000);
        var batch = await Assert.ThrowsAsync<ArgumentException>(async () => await jobs.SendBatchAsync([new Job(1, big), new Job(2, big), new Job(3, big)]));
        Assert.Contains("256000", batch.Message);
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await jobs.SendAsync(new Job(1, "x"), new QueueSendOptions { Delay = TimeSpan.FromHours(24) + TimeSpan.FromSeconds(1) }));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await jobs.SendAsync(new Job(1, "x"), new QueueSendOptions { Delay = TimeSpan.FromSeconds(-1) }));
        await jobs.SendAsync(new Job(1, "x"), new QueueSendOptions { Delay = TimeSpan.FromHours(24) });
        Assert.Equal(2, app.Jobs.Calls); // only the two valid sends reached the host
    }

    [Fact]
    public async Task The_http_route_enqueues()
    {
        using var app = new JobsApp();
        var accepted = await app.Send("POST", "/jobs", "{\"id\":9,\"text\":\"ok\"}", new Dictionary<string, string> { ["content-type"] = "application/json" });
        Assert.Equal(202, accepted.Status);
        Assert.Equal("{\"id\":9,\"text\":\"ok\"}", app.Jobs.Sent.Single().BodyJson);
        Assert.Equal(400, (await app.Send("POST", "/jobs", "null", new Dictionary<string, string> { ["content-type"] = "application/json" })).Status);
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-QUEUE")]
public class QueueConsumerTests
{
    [Fact]
    public async Task A_batch_that_succeeds_is_acknowledged_by_the_platforms_rules_and_the_handler_saw_every_message()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("jobs", "{\"id\":1,\"text\":\"ok\"}", "{\"id\":2,\"text\":\"also\"}");
        Assert.False(outcome.Failed);
        Assert.Equal([0, 1], outcome.Acked);
        Assert.True(outcome.IsAcked(0) && outcome.IsAcked(1));
        Assert.Equal("done:ok:attempt1", app.Kv.Peek("job:1"));
        Assert.Equal("done:also:attempt1", app.Kv.Peek("job:2"));
    }

    [Fact]
    public async Task Retry_marks_one_message_with_its_delay_and_acks_the_rest()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("jobs", "{\"id\":1,\"text\":\"retry-once\"}", "{\"id\":2,\"text\":\"ok\"}");
        Assert.False(outcome.Failed);
        Assert.Equal(TimeSpan.Zero, outcome.Retried[0]);
        Assert.Equal([1], outcome.Acked);
        Assert.False(outcome.IsAcked(0));
        Assert.True(outcome.IsAcked(1));
        Assert.Null(app.Kv.Peek("job:1"));
    }

    [Fact]
    public async Task An_unhandled_exception_retries_the_batch_except_what_was_acknowledged_and_is_logged()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("jobs", "{\"id\":1,\"text\":\"ok\"}", "{\"id\":2,\"text\":\"fail\"}", "{\"id\":3,\"text\":\"ok\"}");
        Assert.True(outcome.Failed);
        Assert.Equal([0], outcome.Acked); // acknowledged before the failure
        Assert.True(outcome.IsAcked(0));
        Assert.False(outcome.IsAcked(1));
        Assert.False(outcome.IsAcked(2)); // the platform retries everything not acknowledged
        var log = Assert.Single(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error);
        Assert.Equal("ProcessJobs", log.Entry.GetProperty("handler").GetString());
        Assert.Contains("job failed: 2", log.Json);
    }

    [Fact]
    public async Task A_frame_that_is_not_JSON_at_all_fails_the_invocation_without_calling_the_handler()
    {
        using var app = new JobsApp();
        Assert.Equal("error", await app.Host.InvokeQueueFrameAsync("jobs", System.Text.Encoding.UTF8.GetBytes("not json")));
        Assert.Empty(app.Kv.Keys);
    }

    [Fact]
    public async Task A_single_message_consumer_settles_each_message_on_its_own()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("mails", "{\"to\":\"ann\",\"subject\":\"hi\"}", "{\"to\":\"bad\",\"subject\":\"x\"}", "{\"to\":\"later\",\"subject\":\"y\"}");
        Assert.False(outcome.Failed); // a message that throws is retried; the invocation itself succeeds
        Assert.Equal(["hi"], [app.Kv.Peek("mail:ann")!]);
        Assert.Equal([0], outcome.Acked);
        Assert.Equal(TimeSpan.Zero, outcome.Retried[1] ?? TimeSpan.Zero); // bad: retried with the queue's default delay
        Assert.Null(outcome.Retried[1]);
        Assert.Equal(TimeSpan.FromSeconds(30), outcome.Retried[2]);
        Assert.Contains(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error && l.Json.Contains("cannot send to bad"));
        Assert.Null(app.Kv.Peek("mail:bad"));
    }

    [Fact]
    public async Task An_explicit_Ack_is_not_overridden_by_an_exception_that_follows()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("mails", "{\"to\":\"ack-then-throw\",\"subject\":\"x\"}", "{\"to\":\"bad\",\"subject\":\"y\"}");
        Assert.False(outcome.Failed);
        Assert.Equal([0], outcome.Acked);
        Assert.False(outcome.Retried.ContainsKey(0), "acknowledged before the exception: not retried");
        Assert.True(outcome.Retried.ContainsKey(1), "an exception without an acknowledgement retries the message");
        Assert.True(outcome.IsAcked(0));
        Assert.False(outcome.IsAcked(1));
        Assert.Contains(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error && l.Json.Contains("failed after the acknowledgement"));
    }

    [Fact]
    public async Task An_undecodable_message_is_logged_with_its_id_retried_alone_and_never_seen_by_the_handler()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("jobs", "{\"id\":1,\"text\":\"ok\"}", "{\"id\":\"not a number\",\"text\":1}", "null", "{\"id\":3,\"text\":\"also\"}");
        Assert.False(outcome.Failed, "an undecodable message does not fail the batch");
        Assert.Equal([0, 3], outcome.Acked);
        Assert.True(outcome.Retried.ContainsKey(1) && outcome.Retried.ContainsKey(2), "the undecodable messages are retried (to reach the dead-letter queue after the maximum retries)");
        Assert.Null(outcome.Retried[1]);
        Assert.False(outcome.IsAcked(1));
        Assert.Equal("done:ok:attempt1", app.Kv.Peek("job:1"));
        Assert.Equal("done:also:attempt1", app.Kv.Peek("job:3"));
        Assert.Equal(2, app.Kv.Keys.Count(k => k.StartsWith("job:", StringComparison.Ordinal)));
        var warnings = app.Host.Logs.Where(l => l.Level == Cloudflare.Workers.Logging.LogLevel.Warning).ToList();
        Assert.Equal(2, warnings.Count);
        Assert.Contains("msg-1", warnings[0].Json);
        Assert.Contains("msg-2", warnings[1].Json);
        Assert.Contains("\"Queue\":\"jobs\"", warnings[0].Json);
    }

    [Fact]
    public async Task When_no_message_can_be_decoded_the_handler_is_not_called_and_every_message_is_retried()
    {
        using var app = new JobsApp();
        var outcome = await app.Host.InvokeQueueAsync("jobs", "{\"id\":\"x\"}", "[1,2]");
        Assert.False(outcome.Failed);
        Assert.Empty(outcome.Acked);
        Assert.Equal([0, 1], outcome.Retried.Keys.OrderBy(k => k));
        Assert.Empty(app.Kv.Keys);
        Assert.DoesNotContain(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error);
        var single = await app.Host.InvokeQueueAsync("mails", "{\"to\":5}");
        Assert.Equal([0], single.Retried.Keys.OrderBy(k => k));
        Assert.Empty(app.Kv.Keys);
    }

    [Fact]
    public async Task An_unknown_queue_is_an_error_for_the_test_and_AckAll_RetryAll_are_encoded()
    {
        using var app = new JobsApp();
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await app.Host.InvokeQueueAsync("nope", "1"));
        var batch = QueueOutcome(true, false);
        Assert.True(batch.AckedAll);
        var retry = QueueOutcome(false, true);
        Assert.True(retry.RetriedAll);
        Assert.False(retry.IsAcked(0));
    }

    private static Cloudflare.Workers.Testing.QueueOutcome QueueOutcome(bool ackAll, bool retryAll) =>
        Cloudflare.Workers.Testing.QueueOutcome.Parse("ok" + (ackAll ? "\nackAll" : string.Empty) + (retryAll ? "\nretryAll\t-" : string.Empty));
}

[Collection("host-bridge")]
[Trait("Suite", "UT-CRON")]
public class CronTests
{
    [Fact]
    public async Task A_cron_event_runs_the_handler_with_the_schedule_and_the_scheduled_time()
    {
        var time = new ManualTime(new DateTimeOffset(2026, 11, 26, 12, 0, 30, TimeSpan.Zero));
        using var app = new JobsApp(time);
        var scheduled = new DateTimeOffset(2026, 11, 26, 12, 0, 0, TimeSpan.Zero);
        Assert.Equal(1, await app.Host.InvokeScheduledAsync("* * * * *", scheduled));
        Assert.Equal(scheduled.ToUnixTimeMilliseconds().ToString(), app.Kv.Peek("cron:last"));
        Assert.StartsWith("2026-11-26T12:00:30", app.Kv.Peek("cron:ran-at"));
        var log = Assert.Single(app.Host.Logs, l => l.Message.StartsWith("Cron"));
        Assert.Equal("EveryMinute", log.Entry.GetProperty("handler").GetString());
        Assert.Equal("* * * * *", log.Entry.GetProperty("props").GetProperty("Schedule").GetString());
    }

    [Fact]
    public async Task A_synchronous_cron_handler_runs_without_the_lock_path()
    {
        using var app = new JobsApp();
        Assert.Equal(1, await app.Host.InvokeScheduledAsync("*/5 * * * *"));
        Assert.Contains(app.Host.Logs, l => l.Message == "Heartbeat */5 * * * *");
    }

    [Fact]
    public async Task A_failing_cron_handler_is_logged_and_rethrown_so_the_platform_retries()
    {
        using var app = new JobsApp();
        app.Kv.Seed("cron:poison", "bad data");
        var e = await Assert.ThrowsAsync<InvalidOperationException>(async () => await app.Host.InvokeScheduledAsync("0 0 1 1 *"));
        Assert.Contains("yearly failed: bad data", e.Message);
        var log = Assert.Single(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error);
        Assert.Equal("Yearly", log.Entry.GetProperty("handler").GetString());
        Assert.Null(app.Kv.Peek("cron:yearly"));
        app.Kv.Seed("cron:poison-removed", "x");
    }

    [Fact]
    public async Task An_expression_no_handler_uses_is_an_error_for_the_test()
    {
        using var app = new JobsApp();
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await app.Host.InvokeScheduledAsync("1 2 3 4 5"));
    }
}
