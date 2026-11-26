using System.Text;
using Cloudflare.Workers;
using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Generated;
using Xunit;

namespace Jobs.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-ENV")]
public class KvTests
{
    [Fact]
    public async Task Text_bytes_and_JSON_round_trip_and_a_missing_key_is_null()
    {
        using var app = new JobsApp();
        var kv = app.Env.Cache;
        Assert.Null(await kv.GetAsync("missing"));
        Assert.Null(await kv.GetBytesAsync("missing"));
        Assert.Null(await kv.GetWithMetadataAsync("missing"));
        await kv.PutAsync("text", "héllo ✓");
        Assert.Equal("héllo ✓", await kv.GetAsync("text"));
        await kv.PutAsync("bytes", new byte[] { 0, 1, 255 });
        Assert.Equal(new byte[] { 0, 1, 255 }, await kv.GetBytesAsync("bytes"));
        await kv.PutAsync("job", new Job(7, "x"), JobsJson.Default.Job);
        Assert.Equal(new Job(7, "x"), await kv.GetAsync("job", JobsJson.Default.Job));
        Assert.Null(await kv.GetAsync("nothing", JobsJson.Default.Job));
        await kv.PutAsync("empty", string.Empty);
        Assert.Equal(string.Empty, await kv.GetAsync("empty"));
    }

    [Fact]
    public async Task Metadata_is_stored_and_returned_as_JSON()
    {
        using var app = new JobsApp();
        await app.Env.Cache.PutAsync("k", "v", new KvPutOptions { MetadataJson = "{\"by\":\"me\",\"n\":3}" });
        var value = await app.Env.Cache.GetWithMetadataAsync("k");
        Assert.Equal("v", Encoding.UTF8.GetString(value!.Value));
        Assert.Equal("{\"by\":\"me\",\"n\":3}", value.MetadataJson);
        await app.Env.Cache.PutAsync("plain", "v");
        Assert.Null((await app.Env.Cache.GetWithMetadataAsync("plain"))!.MetadataJson);
    }

    [Fact]
    public async Task ExpirationTtl_and_Expiration_expire_keys_by_the_test_clock()
    {
        var time = new ManualTime(new DateTimeOffset(2026, 11, 26, 12, 0, 0, TimeSpan.Zero));
        using var app = new JobsApp(time);
        var kv = app.Env.Cache;
        await kv.PutAsync("ttl", "a", new KvPutOptions { ExpirationTtl = TimeSpan.FromMinutes(2) });
        await kv.PutAsync("abs", "b", new KvPutOptions { Expiration = time.GetUtcNow().AddMinutes(5) });
        await kv.PutAsync("forever", "c");
        Assert.Equal(time.GetUtcNow().AddMinutes(2), app.Kv.ExpirationOf("ttl"));
        time.Advance(TimeSpan.FromMinutes(3));
        Assert.Null(await kv.GetAsync("ttl"));
        Assert.Equal("b", await kv.GetAsync("abs"));
        time.Advance(TimeSpan.FromMinutes(3));
        Assert.Null(await kv.GetAsync("abs"));
        Assert.Equal("c", await kv.GetAsync("forever"));
        Assert.Equal(["forever"], (await kv.ListAsync()).Keys.Select(k => k.Name));
    }

    [Fact]
    public async Task Delete_removes_a_key_and_a_missing_key_is_not_an_error()
    {
        using var app = new JobsApp();
        await app.Env.Cache.PutAsync("k", "v");
        await app.Env.Cache.DeleteAsync("k");
        await app.Env.Cache.DeleteAsync("k");
        Assert.Null(await app.Env.Cache.GetAsync("k"));
    }

    [Fact]
    public async Task List_pages_by_prefix_limit_and_cursor_in_key_order()
    {
        using var app = new JobsApp();
        var kv = app.Env.Cache;
        foreach (var key in new[] { "b/2", "a/1", "b/1", "c/1", "b/3" }) await kv.PutAsync(key, key, new KvPutOptions { MetadataJson = "{\"k\":1}", ExpirationTtl = TimeSpan.FromHours(1) });
        var all = await kv.ListAsync();
        Assert.Equal(["a/1", "b/1", "b/2", "b/3", "c/1"], all.Keys.Select(k => k.Name));
        Assert.True(all.ListComplete);
        Assert.Null(all.Cursor);
        Assert.All(all.Keys, k => Assert.NotNull(k.Expiration));
        Assert.All(all.Keys, k => Assert.Equal("{\"k\":1}", k.MetadataJson));
        var seen = new List<string>();
        string? cursor = null;
        var pages = 0;
        do
        {
            var page = await kv.ListAsync(new KvListOptions { Prefix = "b/", Limit = 2, Cursor = cursor });
            seen.AddRange(page.Keys.Select(k => k.Name));
            cursor = page.Cursor;
            pages++;
            Assert.Equal(page.ListComplete, cursor is null);
        }
        while (cursor is not null);
        Assert.Equal(["b/1", "b/2", "b/3"], seen);
        Assert.Equal(2, pages);
        Assert.Empty((await kv.ListAsync(new KvListOptions { Prefix = "zzz" })).Keys);
    }

    [Fact]
    public async Task Client_side_validation_rejects_bad_keys_values_ttl_and_metadata_before_the_host_is_called()
    {
        using var app = new JobsApp();
        var kv = app.Env.Cache;
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.GetAsync(string.Empty));
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.GetAsync("."));
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.GetAsync(".."));
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.PutAsync(new string('k', 513), "v"));
        await kv.PutAsync(new string('k', 512), "v"); // the limit itself is fine
        await kv.PutAsync(new string('é', 256), "v"); // 512 UTF-8 bytes
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.PutAsync(new string('é', 257), "v"));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await kv.PutAsync("k", "v", new KvPutOptions { ExpirationTtl = TimeSpan.FromSeconds(59) }));
        await kv.PutAsync("k", "v", new KvPutOptions { ExpirationTtl = TimeSpan.FromSeconds(60) });
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.PutAsync("k", "v", new KvPutOptions { ExpirationTtl = TimeSpan.FromMinutes(5), Expiration = DateTimeOffset.UtcNow.AddHours(1) }));
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.PutAsync("k", "v", new KvPutOptions { MetadataJson = "{\"x\":\"" + new string('m', 1100) + "\"}" }));
        await Assert.ThrowsAnyAsync<Exception>(async () => await kv.PutAsync("k", "v", new KvPutOptions { MetadataJson = "{not json" }));
        await Assert.ThrowsAsync<ArgumentException>(async () => await kv.PutAsync("big", new byte[KvNamespace.MaxValueBytes + 1]));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await kv.ListAsync(new KvListOptions { Limit = 0 }));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await kv.ListAsync(new KvListOptions { Limit = 1001 }));
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await kv.GetAsync("k", cts.Token));
        Assert.DoesNotContain("big", app.Kv.Keys);
    }

    [Fact]
    public async Task A_namespace_the_environment_does_not_bind_is_a_BindingException_naming_it()
    {
        using var host = Cloudflare.Workers.Testing.TestHost.Create<Env>();
        var e = await Assert.ThrowsAsync<BindingException>(async () => await new Env(host.EnvHandle).Cache.GetAsync("k"));
        Assert.Contains("CACHE", e.Message);
        Assert.Equal("kv", e.Binding);
    }

    [Fact]
    public async Task The_http_routes_round_trip_through_the_middleware_chain_and_the_JSON_result()
    {
        using var app = new JobsApp();
        Assert.Equal(404, (await app.Send("GET", "/kv/a")).Status);
        var put = await app.Send("PUT", "/kv/a", "hello");
        Assert.Equal(204, put.Status);
        Assert.Equal("jobs", put.Headers["x-handled-by"]);
        Assert.Equal("1", put.Headers["x-audited"]);
        Assert.Equal("hello", (await app.Send("GET", "/kv/a")).Text);
        Assert.Equal("{\"by\":\"jobs\"}", (await app.Send("GET", "/kv-metadata/a")).Text);
        var list = await app.Send("GET", "/kv");
        Assert.Equal("application/json", list.Headers["content-type"]);
        Assert.Equal("{\"keys\":[\"a\"],\"complete\":true,\"cursor\":null}", list.Text);
        Assert.Equal(204, (await app.Send("DELETE", "/kv/a")).Status);
        Assert.Equal(404, (await app.Send("GET", "/kv/a")).Status);
    }

    [Fact]
    public async Task Middleware_wraps_every_matched_route_and_UseWhen_only_the_kv_routes_and_404s_bypass_it()
    {
        using var app = new JobsApp();
        MiddlewarePredicate<AuditMiddleware>.Predicate = ctx => ctx.IsHttp && ctx.Request!.Path.StartsWith("/kv", StringComparison.Ordinal);
        var stats = await app.Send("GET", "/stats");
        Assert.Equal("jobs", stats.Headers["x-handled-by"]);
        Assert.False(stats.Headers.Contains("x-audited"));
        Assert.Empty(app.Host.Logs);
        var kv = await app.Send("GET", "/kv/x");
        Assert.Equal("1", kv.Headers["x-audited"]);
        Assert.Contains(app.Host.Logs, l => l.Message == "Audit GET /kv/x");
        var missing = await app.Send("GET", "/nothing");
        Assert.Equal(404, missing.Status);
        Assert.False(missing.Headers.Contains("x-handled-by"));
    }

    [Fact]
    public async Task A_POCO_result_is_JSON_and_the_stats_route_reads_what_cron_wrote()
    {
        using var app = new JobsApp();
        app.Kv.Seed("cron:last", "123");
        var stats = await app.Send("GET", "/stats");
        Assert.Equal(200, stats.Status);
        Assert.Equal("application/json", stats.Headers["content-type"]);
        Assert.Equal("{\"keys\":1,\"lastCron\":\"123\",\"region\":\"local\"}", stats.Text);
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-ENV")]
public class R2Tests
{
    [Fact]
    public async Task Put_get_head_delete_round_trip_with_content_type_and_custom_metadata()
    {
        var time = new ManualTime(new DateTimeOffset(2026, 11, 26, 12, 0, 0, TimeSpan.Zero));
        using var app = new JobsApp(time);
        var bucket = app.Env.Uploads;
        Assert.Null(await bucket.GetAsync("nope"));
        Assert.Null(await bucket.HeadAsync("nope"));
        var stored = await bucket.PutAsync("a/b.txt", "héllo", new R2PutOptions { ContentType = "text/plain", CustomMetadata = new Dictionary<string, string> { ["k"] = "v" } });
        Assert.Equal("a/b.txt", stored.Key);
        Assert.Equal(Encoding.UTF8.GetByteCount("héllo"), stored.Size);
        Assert.Equal(time.GetUtcNow(), stored.Uploaded);
        var file = await bucket.GetAsync("a/b.txt");
        Assert.Equal("héllo", file!.ReadAsString());
        Assert.Equal("text/plain", file.ContentType);
        Assert.Equal("v", file.CustomMetadata["k"]);
        Assert.Equal(stored.ETag, file.ETag);
        var head = await bucket.HeadAsync("a/b.txt");
        Assert.Equal(file.Size, head!.Size);
        await bucket.PutAsync("bin", new byte[] { 1, 2, 3 });
        Assert.Equal(new byte[] { 1, 2, 3 }, (await bucket.GetAsync("bin"))!.Body);
        Assert.Null((await bucket.GetAsync("bin"))!.ContentType);
        await bucket.DeleteAsync("a/b.txt");
        await bucket.DeleteAsync("a/b.txt");
        Assert.Null(await bucket.GetAsync("a/b.txt"));
    }

    [Fact]
    public async Task List_pages_and_groups_by_delimiter()
    {
        using var app = new JobsApp();
        var bucket = app.Env.Uploads;
        foreach (var key in new[] { "a/1", "a/2", "b/1", "root" }) await bucket.PutAsync(key, key);
        var grouped = await bucket.ListAsync(new R2ListOptions { Delimiter = "/" });
        Assert.Equal(["root"], grouped.Objects.Select(o => o.Key));
        Assert.Equal(["a/", "b/"], grouped.DelimitedPrefixes);
        var seen = new List<string>();
        string? cursor = null;
        do
        {
            var page = await bucket.ListAsync(new R2ListOptions { Prefix = "a/", Limit = 1, Cursor = cursor });
            seen.AddRange(page.Objects.Select(o => o.Key));
            cursor = page.Cursor;
            Assert.Equal(page.Truncated, cursor is not null);
        }
        while (cursor is not null);
        Assert.Equal(["a/1", "a/2"], seen);
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () => await bucket.ListAsync(new R2ListOptions { Limit = 1001 }));
    }

    [Fact]
    public async Task The_http_routes_store_and_serve_files_with_their_content_type()
    {
        using var app = new JobsApp();
        var put = await app.Send("PUT", "/files/x.txt", "file body", new Dictionary<string, string> { ["content-type"] = "text/plain" });
        Assert.Equal(201, put.Status);
        Assert.False(string.IsNullOrEmpty(put.Headers["etag"]));
        var get = await app.Send("GET", "/files/x.txt");
        Assert.Equal("file body", get.Text);
        Assert.Equal("text/plain", get.Headers["content-type"]);
        Assert.Equal("jobs", get.Headers["x-source"]);
        Assert.Contains("\"key\":\"x.txt\"", (await app.Send("GET", "/files")).Text);
        Assert.Equal(204, (await app.Send("DELETE", "/files/x.txt")).Status);
        Assert.Equal(404, (await app.Send("GET", "/files/x.txt")).Status);
    }
}
