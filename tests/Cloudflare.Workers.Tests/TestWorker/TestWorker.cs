using System.Net;
using System.Text.Json.Serialization;
using Cloudflare.Workers;
using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Generated;
using Cloudflare.Workers.D1;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Logging;

namespace Cloudflare.Workers.Tests.TestWorker;

[WorkerEnv]
public partial class Env
{
    [D1Database("app-db")] public partial D1Database Db { get; }

    [Var(Default = "https://api.example.test")] public partial string ApiOrigin { get; }

    [Var] public partial string Region { get; }

    [Secret] public partial Secret PaymentsApiKey { get; }

    [Secret("OPTIONAL_TOKEN")] public partial Secret Token { get; }
}

[D1Row]
public sealed partial record Order(long Id, string Customer, long AmountCents, string? Note, DateTimeOffset CreatedAt);

public enum Level { Low, High, Urgent }

[D1Row]
public sealed partial record Ticket(
    long Id,
    int Qty,
    Level Level,
    Level? Previous,
    [property: Column("mood", AsText = true)] Level Mood,
    [property: Column(AsText = true)] Level? Alt,
    decimal Price,
    decimal? Discount);

public sealed record NewOrder(string Customer, long AmountCents, string? Note);

public sealed record Health(string Status, int Orders);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(Order))]
[JsonSerializable(typeof(NewOrder))]
[JsonSerializable(typeof(Health))]
[JsonSerializable(typeof(List<Order>))]
public partial class TestJson : JsonSerializerContext
{
}

public interface IClock
{
    long Now { get; }
}

public sealed class SystemClock(TimeProvider time) : IClock
{
    public long Now => time.GetUtcNow().ToUnixTimeSeconds();
}

public sealed class OrderService(Env env, ILogger<OrderService> logger, IClock clock)
{
    public static int Created;
    public int Id { get; } = ++Created;

    public async Task<long> CreateAsync(NewOrder order, CancellationToken ct)
    {
        var result = await env.Db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES (?1, ?2, ?3)").Bind(order.Customer, order.AmountCents, order.Note).RunAsync(ct);
        logger.LogInformation("Created order {OrderId} for {Customer} ({AmountCents} cents) at {Now}", result.LastRowId, order.Customer, order.AmountCents, clock.Now);
        return result.LastRowId;
    }
}

public sealed class Transient
{
    public static int Created;

    public Transient() => Created++;
}

public class OrderHandlers(Env env, OrderService service, ILogger<OrderHandlers> logger, Transient a, Transient b, IFetch fetch)
{
    [CloudflareWorker("ListOrders")]
    public async Task<WorkerResponse> List([HttpRoute("GET", "orders")] WorkerRequest req, WorkerContext context)
    {
        var all = await env.Db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders ORDER BY id").AllAsync<Order>(context.CancellationToken);
        var res = req.CreateResponse();
        res.WriteAsJson(all.Results.ToList());
        return res;
    }

    [CloudflareWorker("GetOrder")]
    public async Task<WorkerResponse> Get([HttpRoute("GET", "orders/{id:long}")] WorkerRequest req, long id)
    {
        var order = await env.Db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders WHERE id = ?1").Bind(id).FirstAsync<Order>();
        if (order is null) return req.CreateResponse(HttpStatusCode.NotFound);
        var res = req.CreateResponse();
        res.WriteAsJson(order);
        return res;
    }

    [CloudflareWorker("CreateOrder")]
    public async Task<WorkerResponse> Create([HttpRoute("POST", "orders")] WorkerRequest req, WorkerContext context)
    {
        var input = await req.ReadFromJsonAsync<NewOrder>();
        if (input is null) return req.CreateResponse(HttpStatusCode.BadRequest);
        var id = await service.CreateAsync(input, context.CancellationToken);
        var res = req.CreateResponse(HttpStatusCode.Created);
        res.Headers.Set("location", "/orders/" + id);
        res.WriteAsJson(new Health("created", (int)id));
        return res;
    }

    [CloudflareWorker("Count")]
    public async Task<WorkerResponse> Count([HttpRoute("GET", "count")] WorkerRequest req)
    {
        var count = await env.Db.Prepare("SELECT COUNT(*) FROM orders").FirstValueAsync<long>();
        var res = req.CreateResponse();
        res.WriteString(count.ToString());
        return res;
    }

    [CloudflareWorker("Batch")]
    public async Task<WorkerResponse> Batch([HttpRoute("POST", "orders/batch")] WorkerRequest req, WorkerContext context)
    {
        var fail = req.Query["fail"] == "1";
        try
        {
            var results = await env.Db.BatchAsync(
                [
                    env.Db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES (?1, ?2)").Bind("batch-a", 100),
                    fail ? env.Db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES (?1, ?2)").Bind("batch-b", -1) : env.Db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES (?1, ?2)").Bind("batch-b", 200),
                ],
                context.CancellationToken);
            var res = req.CreateResponse();
            res.WriteString(string.Join(",", results.Select(r => r.Meta.Changes)));
            return res;
        }
        catch (D1Exception e)
        {
            var res = req.CreateResponse(HttpStatusCode.Conflict);
            res.WriteString($"batch failed at {e.StatementIndex}");
            return res;
        }
    }

    [CloudflareWorker("Seed")]
    public async Task<WorkerResponse> Seed([HttpRoute("POST", "seed/{n:int}")] WorkerRequest req, int n)
    {
        var statements = new List<D1Statement>();
        for (var i = 0; i < n; i++) statements.Add(env.Db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES (?1, ?2, ?3)").Bind("seed-" + i, i * 10, i % 3 == 0 ? D1Value.Null : "n" + i));
        await env.Db.BatchAsync(statements);
        return req.CreateResponse(HttpStatusCode.NoContent);
    }

    [CloudflareWorker("Whoami")]
    public WorkerResponse Whoami([HttpRoute("GET", "whoami")] WorkerRequest req, WorkerContext context)
    {
        using var scope = logger.BeginScope("tenant", "acme");
        logger.LogInformation("Whoami from {Origin} secret {Secret}", env.ApiOrigin, env.PaymentsApiKey);
        var res = req.CreateResponse();
        res.WriteString($"{env.ApiOrigin}|{env.PaymentsApiKey}|{service.Id}|{ReferenceEquals(a, b)}|{context.Env.ApiOrigin}");
        return res;
    }

    [CloudflareWorker("Reveal")]
    public WorkerResponse Reveal([HttpRoute("GET", "reveal")] WorkerRequest req)
    {
        var res = req.CreateResponse();
        res.WriteString(env.PaymentsApiKey.Reveal());
        return res;
    }

    [CloudflareWorker("MissingSecret")]
    public WorkerResponse MissingSecret([HttpRoute("GET", "missing-secret")] WorkerRequest req)
    {
        _ = env.Token;
        return req.CreateResponse();
    }

    [CloudflareWorker("Upstream")]
    public async Task<WorkerResponse> Upstream([HttpRoute("GET", "upstream")] WorkerRequest req)
    {
        var r = await fetch.FetchAsync(env.ApiOrigin + "/ping");
        var res = req.CreateResponse();
        res.WriteString("upstream " + r.Status + " " + await r.ReadAsStringAsync());
        return res;
    }

    [CloudflareWorker("Explode")]
    public WorkerResponse Explode([HttpRoute("GET", "explode")] WorkerRequest req) => throw new InvalidOperationException("kaboom " + env.PaymentsApiKey);
}

/// <summary>The Program.cs of the test Worker: unconditional registration statements the generator reads.</summary>
public static class TestProgram
{
    public static void Configure(string[] args)
    {
        var builder = WorkerApplication.CreateBuilder(args);
        builder.Services.AddSingleton<IClock, SystemClock>();
        builder.Services.AddScoped<OrderService>();
        builder.Services.AddTransient<Transient>();
        builder.Logging.SetMinimumLevel(LogLevel.Debug);
    }
}
