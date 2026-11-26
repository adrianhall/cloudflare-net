using System.Net;

namespace Jobs;

/// <summary>HTTP routes over KV, R2 and the jobs queue, plus the cron and queue handlers.</summary>
public class JobHandlers(Env env, IClock clock, ILogger<JobHandlers> logger)
{
    // ---- KV ----

    /// <summary>GET /kv/{key}: the value as text, or 404.</summary>
    [CloudflareWorker("KvGet")]
    public async Task<WorkerResponse> KvGet([HttpRoute("GET", "kv/{key}")] WorkerRequest req, string key, WorkerContext context)
    {
        var value = await env.Cache.GetAsync(key, context.CancellationToken);
        if (value is null) return req.CreateResponse(HttpStatusCode.NotFound);
        var res = req.CreateResponse();
        res.WriteString(value);
        return res;
    }

    /// <summary>PUT /kv/{key}[?ttl=seconds]: stores the body text; 204.</summary>
    [CloudflareWorker("KvPut")]
    public async Task<WorkerResponse> KvPut([HttpRoute("PUT", "kv/{key}")] WorkerRequest req, string key, WorkerContext context)
    {
        var ttl = req.Query["ttl"] is { } text && int.TryParse(text, out var seconds) ? TimeSpan.FromSeconds(seconds) : (TimeSpan?)null;
        await env.Cache.PutAsync(key, await req.ReadAsStringAsync(), new KvPutOptions { ExpirationTtl = ttl, MetadataJson = "{\"by\":\"jobs\"}" }, context.CancellationToken);
        return req.CreateResponse(HttpStatusCode.NoContent);
    }

    /// <summary>DELETE /kv/{key}: deletes (a missing key is fine); 204.</summary>
    [CloudflareWorker("KvDelete")]
    public async Task<WorkerResponse> KvDelete([HttpRoute("DELETE", "kv/{key}")] WorkerRequest req, string key, WorkerContext context)
    {
        await env.Cache.DeleteAsync(key, context.CancellationToken);
        return req.CreateResponse(HttpStatusCode.NoContent);
    }

    /// <summary>GET /kv?prefix=&amp;limit=&amp;cursor=: one page of keys; a POCO result is serialised as JSON.</summary>
    [CloudflareWorker("KvList")]
    public async Task<KeyPage> KvList([HttpRoute("GET", "kv")] WorkerRequest req, WorkerContext context)
    {
        var limit = req.Query["limit"] is { } l && int.TryParse(l, out var n) ? n : (int?)null;
        var page = await env.Cache.ListAsync(new KvListOptions { Prefix = req.Query["prefix"], Limit = limit, Cursor = req.Query["cursor"] }, context.CancellationToken);
        return new KeyPage(page.Keys.Select(k => k.Name).ToList(), page.ListComplete, page.Cursor);
    }

    /// <summary>GET /kv-metadata/{key}: the metadata of a key as JSON text, or 404.</summary>
    [CloudflareWorker("KvMetadata")]
    public async Task<WorkerResponse> KvMetadata([HttpRoute("GET", "kv-metadata/{key}")] WorkerRequest req, string key, WorkerContext context)
    {
        var value = await env.Cache.GetWithMetadataAsync(key, context.CancellationToken);
        if (value is null) return req.CreateResponse(HttpStatusCode.NotFound);
        var res = req.CreateResponse();
        res.WriteString(value.MetadataJson ?? "null");
        return res;
    }

    // ---- R2 ----

    /// <summary>PUT /files/{name}: stores the body with its content type; 201.</summary>
    [CloudflareWorker("FilePut")]
    public async Task<WorkerResponse> FilePut([HttpRoute("PUT", "files/{name}")] WorkerRequest req, string name, WorkerContext context)
    {
        var stored = await env.Uploads.PutAsync(name, await req.ReadAsBytesAsync(), new R2PutOptions { ContentType = req.Headers["content-type"], CustomMetadata = new Dictionary<string, string> { ["source"] = "jobs" } }, context.CancellationToken);
        var res = req.CreateResponse(HttpStatusCode.Created);
        res.Headers.Set("etag", stored.ETag);
        return res;
    }

    /// <summary>GET /files/{name}: the file, or 404.</summary>
    [CloudflareWorker("FileGet")]
    public async Task<WorkerResponse> FileGet([HttpRoute("GET", "files/{name}")] WorkerRequest req, string name, WorkerContext context)
    {
        var file = await env.Uploads.GetAsync(name, context.CancellationToken);
        if (file is null) return req.CreateResponse(HttpStatusCode.NotFound);
        var res = req.CreateResponse();
        res.WriteBytes(file.Body);
        if (file.ContentType is { } contentType) res.Headers.Set("content-type", contentType);
        res.Headers.Set("x-source", file.CustomMetadata.GetValueOrDefault("source", ""));
        return res;
    }

    /// <summary>DELETE /files/{name}: 204.</summary>
    [CloudflareWorker("FileDelete")]
    public async Task<WorkerResponse> FileDelete([HttpRoute("DELETE", "files/{name}")] WorkerRequest req, string name, WorkerContext context)
    {
        await env.Uploads.DeleteAsync(name, context.CancellationToken);
        return req.CreateResponse(HttpStatusCode.NoContent);
    }

    /// <summary>GET /files?prefix=&amp;limit=&amp;cursor=: one page of files.</summary>
    [CloudflareWorker("FileList")]
    public async Task<FilePage> FileList([HttpRoute("GET", "files")] WorkerRequest req, WorkerContext context)
    {
        var limit = req.Query["limit"] is { } l && int.TryParse(l, out var n) ? n : (int?)null;
        var page = await env.Uploads.ListAsync(new R2ListOptions { Prefix = req.Query["prefix"], Limit = limit, Cursor = req.Query["cursor"] }, context.CancellationToken);
        return new FilePage(page.Objects.Select(o => new FileEntry(o.Key, o.Size, o.ContentType)).ToList(), page.Truncated, page.Cursor);
    }

    // ---- Queue ----

    /// <summary>POST /jobs: sends the JSON body to the jobs queue; 202.</summary>
    [CloudflareWorker("EnqueueJob")]
    public async Task<WorkerResponse> Enqueue([HttpRoute("POST", "jobs")] WorkerRequest req, WorkerContext context)
    {
        var job = await req.ReadFromJsonAsync<Job>();
        if (job is null) return req.CreateResponse(HttpStatusCode.BadRequest);
        await env.Jobs.SendAsync(job, new QueueSendOptions { Delay = TimeSpan.FromSeconds(0) }, context.CancellationToken);
        return req.CreateResponse(HttpStatusCode.Accepted);
    }

    /// <summary>POST /mails: sends the JSON body to the mails queue; 202.</summary>
    [CloudflareWorker("EnqueueMail")]
    public async Task<WorkerResponse> EnqueueMail([HttpRoute("POST", "mails")] WorkerRequest req, WorkerContext context)
    {
        var mail = await req.ReadFromJsonAsync<Mail>();
        if (mail is null) return req.CreateResponse(HttpStatusCode.BadRequest);
        await env.Mails.SendAsync(mail, null, context.CancellationToken);
        return req.CreateResponse(HttpStatusCode.Accepted);
    }

    /// <summary>GET /stats: a POCO result as JSON.</summary>
    [CloudflareWorker("Stats")]
    public async Task<Stats> GetStats([HttpRoute("GET", "stats")] WorkerRequest req, WorkerContext context)
    {
        var keys = await env.Cache.ListAsync(null, context.CancellationToken);
        return new Stats(keys.Keys.Count, await env.Cache.GetAsync("cron:last", context.CancellationToken), "local");
    }

    /// <summary>The queue consumer: <c>retry-once</c> is retried after the first attempt, <c>fail</c> throws, everything else is stored as <c>job:&lt;id&gt;</c> in KV.</summary>
    [CloudflareWorker("ProcessJobs")]
    public async Task ProcessJobs([QueueConsumer("jobs", MaxBatchSize = 10, MaxBatchTimeoutSeconds = 1, MaxRetries = 2)] QueueBatch<Job> batch, WorkerContext context)
    {
        foreach (var message in batch.Messages)
        {
            if (message.Body.Text == "fail") throw new InvalidOperationException("job failed: " + message.Body.Id);
            if (message.Body.Text == "retry-once" && message.Attempts == 1)
            {
                logger.LogInformation("Retrying job {JobId} (attempt {Attempt})", message.Body.Id, message.Attempts);
                message.Retry(TimeSpan.Zero);
                continue;
            }

            await env.Cache.PutAsync("job:" + message.Body.Id, $"done:{message.Body.Text}:attempt{message.Attempts}", null, context.CancellationToken);
            message.Ack();
        }
    }

    /// <summary>The single-message consumer: the platform's rules apply per message (a thrown exception retries only that message, unless it was acknowledged first).</summary>
    [CloudflareWorker("SendMails")]
    public async Task SendMails([QueueConsumer("mails", MaxBatchTimeoutSeconds = 1)] QueueMessage<Mail> message, WorkerContext context)
    {
        if (message.Body.To == "bad") throw new InvalidOperationException("cannot send to " + message.Body.To);
        if (message.Body.To == "ack-then-throw")
        {
            message.Ack();
            throw new InvalidOperationException("failed after the acknowledgement");
        }

        if (message.Body.To == "later" && message.Attempts == 1)
        {
            message.Retry(TimeSpan.FromSeconds(30));
            return;
        }

        await env.Cache.PutAsync("mail:" + message.Body.To, message.Body.Subject, null, context.CancellationToken);
    }

    // ---- Cron ----

    /// <summary>Every minute: records the scheduled time in KV.</summary>
    [CloudflareWorker("EveryMinute")]
    public async Task EveryMinute([CronTrigger("* * * * *")] CronContext cron, WorkerContext context)
    {
        logger.LogInformation("Cron {Schedule} scheduled for {Scheduled}", cron.Schedule, cron.ScheduledTime.ToString("o"));
        await env.Cache.PutAsync("cron:last", cron.ScheduledTime.ToUnixTimeMilliseconds().ToString(), null, context.CancellationToken);
        await env.Cache.PutAsync("cron:ran-at", clock.UtcNow.ToString("o"), null, context.CancellationToken);
    }

    /// <summary>Once a year: fails when KV holds <c>cron:poison</c> (so the failure path of the scheduled entry can be tested).</summary>
    [CloudflareWorker("Yearly")]
    public async Task Yearly([CronTrigger("0 0 1 1 *")] CronContext cron, WorkerContext context)
    {
        if (await env.Cache.GetAsync("cron:poison", context.CancellationToken) is { } reason) throw new InvalidOperationException("yearly failed: " + reason);
        await env.Cache.PutAsync("cron:yearly", cron.Schedule, null, context.CancellationToken);
    }

    /// <summary>Every five minutes: a synchronous cron handler (no lock, no linger).</summary>
    [CloudflareWorker("Heartbeat")]
    public void Heartbeat([CronTrigger("*/5 * * * *")] CronContext cron) => logger.LogInformation("Heartbeat {Schedule}", cron.Schedule);
}
