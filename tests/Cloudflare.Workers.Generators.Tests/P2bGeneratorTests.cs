using System;
using System.Linq;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

internal static class Ctx
{
    /// <summary>A JsonSerializerContext the harness can compile (it does not run the System.Text.Json generator that normally completes it).</summary>
    internal static string Context(string name, params string[] types) =>
        string.Join("\n", types.Select(t => $"[System.Text.Json.Serialization.JsonSerializable(typeof({t}))]")) +
        $"\npublic partial class {name} : System.Text.Json.Serialization.JsonSerializerContext\n{{\n    public {name}() : base(null) {{ }}\n    public static {name} Default {{ get; }} = new();\n    public override System.Text.Json.Serialization.Metadata.JsonTypeInfo? GetTypeInfo(System.Type type) => null;\n    protected override System.Text.Json.JsonSerializerOptions? GeneratedSerializerOptions => null;\n}}\n";
}

/// <summary>AT-CFW0004: the cron validator through the generator (5-field accepted, 6-field NCRONTAB and malformed expressions rejected).</summary>
[Trait("Suite", "AT-CFW0004")]
public class CronAnalyzerTests
{
    private static string[] Errors(string cron)
    {
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("Tick")] public Task Tick([CronTrigger("{{cron}}")] CronContext c) => Task.CompletedTask; }
            """);
        return GeneratorHarness.GeneratorErrorIds(result);
    }

    [Theory]
    [InlineData("0 2 * * *")]
    [InlineData("*/5 * * * *")]
    [InlineData("* * * * *")]
    [InlineData("0 0 1,15 * *")]
    [InlineData("0 9-17 * * MON-FRI")]
    [InlineData("30 4 1-31/2 JAN,JUN *")]
    [InlineData("0 0 L * *")]
    [InlineData("0 0 15W * *")]
    [InlineData("0 0 * * 5#2")]
    [InlineData("0 0 * * 5L")]
    [InlineData("59 23 31 12 7")]
    public void A_valid_five_field_expression_is_accepted(string cron) => Assert.Empty(Errors(cron));

    [Theory]
    [InlineData("0 0 2 * * *")]
    [InlineData("*/5 * * * * *")]
    public void A_six_field_NCRONTAB_expression_is_CFW0004_and_the_message_names_the_five_field_form(string cron)
    {
        Assert.Contains("CFW0004", Errors(cron));
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("Tick")] public Task Tick([CronTrigger("{{cron}}")] CronContext c) => Task.CompletedTask; }
            """);
        Assert.Contains("6 fields", GeneratorHarness.DescribeErrors(result));
        Assert.Contains(string.Join(" ", cron.Split(' ')[1..]), GeneratorHarness.DescribeErrors(result));
    }

    [Theory]
    [InlineData("")]
    [InlineData("* * * *")]
    [InlineData("60 * * * *")]
    [InlineData("* 24 * * *")]
    [InlineData("* * 0 * *")]
    [InlineData("* * * 13 *")]
    [InlineData("* * * * 8")]
    [InlineData("*/0 * * * *")]
    [InlineData("5-1 * * * *")]
    [InlineData("a * * * *")]
    [InlineData("1,,2 * * * *")]
    [InlineData("* * * FOO *")]
    public void An_invalid_expression_is_CFW0004(string cron) => Assert.Contains("CFW0004", Errors(cron));
}

[Trait("Suite", "GT-HANDLER")]
public class TriggerGeneratorTests
{
    private const string Source = """
        using System.Threading.Tasks;
        using Cloudflare.Workers;

        namespace Demo;

        public sealed record Job(int Id);

        {CTX}

        public class H
        {
            [CloudflareWorker("Nightly")]
            public async Task Nightly([CronTrigger("0 2 * * *")] CronContext cron, WorkerContext ctx) { await Task.Yield(); }

            [CloudflareWorker("Hourly")]
            public void Hourly([CronTrigger("0 * * * *")] CronContext cron) { }

            [CloudflareWorker("Jobs")]
            public Task Jobs([QueueConsumer("jobs", MaxBatchSize = 25, MaxBatchTimeoutSeconds = 10, MaxRetries = 5, DeadLetterQueue = "jobs-dlq")] QueueBatch<Job> batch) => Task.CompletedTask;

            [CloudflareWorker("Mails")]
            public void Mails([QueueConsumer("mails")] QueueMessage<Job> message) { }
        }
        """;

    private static string Src => Source.Replace("{CTX}", Ctx.Context("Json", "Job"));

    [Fact]
    public void Cron_and_queue_handlers_get_dispatcher_entries_and_manifest_sections()
    {
        var result = GeneratorHarness.Run(Src);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        GeneratorHarness.MatchSnapshot("Triggers.dispatcher", GeneratorHarness.Generated(result, "CloudflareDispatcher.g.cs"));
        GeneratorHarness.MatchSnapshot("Triggers.manifest", GeneratorHarness.Generated(result, "CloudflareManifest.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void The_manifest_has_the_scheduled_and_queues_entries_with_async_flags_and_bounds()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Src), "CloudflareManifest.g.cs");
        Assert.Contains("\"scheduled\":[{\"name\":\"Hourly\",\"index\":0,\"cron\":\"0 * * * *\",\"async\":false},{\"name\":\"Nightly\",\"index\":1,\"cron\":\"0 2 * * *\",\"async\":true}]", text);
        Assert.Contains("\"queue\":\"jobs\",\"maxBatchSize\":25,\"maxBatchTimeout\":10,\"maxRetries\":5,\"deadLetterQueue\":\"jobs-dlq\",\"async\":true", text);
        Assert.Contains("\"queue\":\"mails\",\"maxBatchSize\":10,\"maxBatchTimeout\":5,\"maxRetries\":3,\"async\":false", text);
    }

    [Theory]
    [InlineData("MaxBatchSize = 0")]
    [InlineData("MaxBatchSize = 101")]
    [InlineData("MaxBatchTimeoutSeconds = 61")]
    [InlineData("MaxBatchTimeoutSeconds = -1")]
    [InlineData("MaxRetries = 101")]
    [InlineData("DeadLetterQueue = \"\"")]
    [InlineData("DeadLetterQueue = \"q\"")]
    public void Queue_attribute_bounds_are_validated_at_build(string argument)
    {
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public sealed record Job(int Id);
            public class H { [CloudflareWorker("J")] public Task J([QueueConsumer("q", {{argument}})] QueueBatch<Job> b) => Task.CompletedTask; }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void A_queue_name_with_bad_characters_and_two_consumers_of_one_queue_are_errors()
    {
        var bad = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public sealed record Job(int Id);
            public class H { [CloudflareWorker("J")] public Task J([QueueConsumer("bad name!")] QueueBatch<Job> b) => Task.CompletedTask; }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(bad));
        var two = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public sealed record Job(int Id);
            public class H
            {
                [CloudflareWorker("A")] public Task A([QueueConsumer("q")] QueueBatch<Job> b) => Task.CompletedTask;
                [CloudflareWorker("B")] public Task B([QueueConsumer("q")] QueueBatch<Job> b) => Task.CompletedTask;
            }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(two));
    }

    [Theory]
    [InlineData("public WorkerResponse X([CronTrigger(\"* * * * *\")] CronContext c) => null!;")]
    [InlineData("public Task X([CronTrigger(\"* * * * *\")] string c) => Task.CompletedTask;")]
    [InlineData("public Task X([CronTrigger(\"* * * * *\")] CronContext c, int id) => Task.CompletedTask;")]
    [InlineData("public Task X([QueueConsumer(\"q\")] string c) => Task.CompletedTask;")]
    public void Cron_and_queue_handlers_with_a_wrong_shape_are_CFW0090(string method)
    {
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] {{method}} }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void A_queue_body_type_outside_every_JsonSerializerContext_is_CFW0006()
    {
        var result = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public sealed record Job(int Id);
            public sealed record Other(int Id);
            public class H { [CloudflareWorker("J")] public Task J([QueueConsumer("q")] QueueBatch<Other> b) => Task.CompletedTask; }
            """ + Ctx.Context("Json", "Job"));
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void Fragment_inputs_include_the_bindings_of_kv_r2_and_queue_producers()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            using Cloudflare.Workers.Generated;
            namespace Demo;
            public sealed record Job(int Id);
            [WorkerEnv]
            public partial class Env
            {
                [KvNamespace("cache")] public partial KvNamespace Cache { get; }
                [R2Bucket("uploads")] public partial R2Bucket Uploads { get; }
                [QueueProducer("jobs")] public partial QueueProducer<Job> Jobs { get; }
                [KvNamespace("sessions", Name = "SESSION_STORE")] public partial KvNamespace Sessions { get; }
            }
            public class H(Env env) { [CloudflareWorker("S")] public async System.Threading.Tasks.Task S([HttpRoute("GET", "s")] WorkerRequest r) { await env.Jobs.SendAsync(new Job(1)); } }
            """ + Ctx.Context("Json", "Job"));
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var manifest = GeneratorHarness.Generated(result, "CloudflareManifest.g.cs");
        Assert.Contains("{\"name\":\"CACHE\",\"type\":\"kv\",\"namespace\":\"cache\"}", manifest);
        Assert.Contains("{\"name\":\"JOBS\",\"type\":\"queue\",\"queue\":\"jobs\"}", manifest);
        Assert.Contains("{\"name\":\"SESSION_STORE\",\"type\":\"kv\",\"namespace\":\"sessions\"}", manifest);
        Assert.Contains("{\"name\":\"UPLOADS\",\"type\":\"r2\",\"bucket\":\"uploads\"}", manifest);
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void A_service_binding_is_generated_with_the_env_name_and_lands_in_the_manifest()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            namespace Demo;
            [WorkerEnv]
            public partial class Env
            {
                [ServiceBinding("auth-worker")] public partial ServiceBinding Auth { get; }
                [ServiceBinding("billing", Name = "BILLING_SVC")] public partial ServiceBinding Billing { get; }
            }
            public class H(Env env) { [CloudflareWorker("S")] public async System.Threading.Tasks.Task<WorkerResponse> S([HttpRoute("GET", "s")] WorkerRequest r) => await env.Auth.FetchAsync(r); }
            """);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var env = GeneratorHarness.Generated(result, "Env.g.cs");
        Assert.Contains("ServiceBinding(Handle, \"AUTH\")", env);
        Assert.Contains("ServiceBinding(Handle, \"BILLING_SVC\")", env);
        var manifest = GeneratorHarness.Generated(result, "CloudflareManifest.g.cs");
        Assert.Contains("{\"name\":\"AUTH\",\"type\":\"service\",\"worker\":\"auth-worker\"}", manifest);
        Assert.Contains("{\"name\":\"BILLING_SVC\",\"type\":\"service\",\"worker\":\"billing\"}", manifest);
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Theory]
    [InlineData("[Var(Name = \"CFW_QUEUES\", Default = \"x\")] public partial string Anything { get; }")]
    [InlineData("[Var(Default = \"x\")] public partial string CfwQueues { get; }")]
    [InlineData("[Secret(Name = \"CFW_QUEUE_ORDER_EVENTS\")] public partial Secret Anything { get; }")]
    [InlineData("[KvNamespace(\"cache\", Name = \"CFW_ANYTHING\")] public partial KvNamespace Cache { get; }")]
    public void The_CFW_prefix_is_reserved_for_the_SDK_CFW0009(string property)
    {
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers.Bindings;
            namespace Demo;
            [WorkerEnv]
            public partial class Env { {{property}} }
            """);
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(result));
        Assert.Contains("reserved", GeneratorHarness.DescribeErrors(result));
    }

    [Fact]
    public void Names_that_merely_resemble_the_reserved_prefix_are_fine()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers.Bindings;
            namespace Demo;
            [WorkerEnv]
            public partial class Env
            {
                [Var(Name = "CFWX_QUEUES", Default = "x")] public partial string A { get; }
                [Var(Name = "MY_CFW_QUEUES", Default = "x")] public partial string B { get; }
                [Var(Name = "cfw_queues", Default = "x")] public partial string C { get; }
            }
            """);
        Assert.DoesNotContain("CFW0009", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void A_service_binding_property_of_the_wrong_type_is_CFW0009()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            namespace Demo;
            [WorkerEnv]
            public partial class Env { [ServiceBinding("auth")] public partial KvNamespace Auth { get; } }
            public class H(Env env) { [CloudflareWorker("S")] public WorkerResponse S([HttpRoute("GET", "s")] WorkerRequest r) => r.CreateResponse(); }
            """);
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void Sending_a_type_no_context_covers_is_CFW0006()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            namespace Demo;
            public sealed record Job(int Id);
            [WorkerEnv]
            public partial class Env { [QueueProducer("jobs")] public partial QueueProducer<Job> Jobs { get; } }
            public class H(Env env) { [CloudflareWorker("S")] public async System.Threading.Tasks.Task S([HttpRoute("GET", "s")] WorkerRequest r) { await env.Jobs.SendAsync(new Job(1)); } }
            """);
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(result));
    }
}

[Trait("Suite", "GT-MIDDLEWARE")]
public class MiddlewareGeneratorTests
{
    private const string Source = """
        using System;
        using System.Threading.Tasks;
        using Cloudflare.Workers;

        namespace Demo;

        public sealed class Timing : IWorkerMiddleware
        {
            public async ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next) { await next(context); }
        }

        public sealed class Auth(TimeProvider time) : IWorkerMiddleware
        {
            public ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next) => next(context);
        }

        public static class Program
        {
            public static void Configure()
            {
                var builder = WorkerApplication.CreateBuilder();
                builder.UseMiddleware<Timing>();
                builder.UseWhen<Auth>(ctx => ctx.IsHttp);
            }
        }

        public class H
        {
            [CloudflareWorker("Hello")]
            public WorkerResponse Hello([HttpRoute("GET", "hello")] WorkerRequest r) => r.CreateResponse();
        }
        """;

    [Fact]
    public void The_chain_is_inlined_in_registration_order_and_every_handler_becomes_async()
    {
        var result = GeneratorHarness.Run(Source);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var text = GeneratorHarness.Generated(result, "CloudflareDispatcher.g.cs");
        GeneratorHarness.MatchSnapshot("Middleware.dispatcher", text);
        Assert.True(text.IndexOf("MiddlewarePredicate<global::Demo.Auth>", StringComparison.Ordinal) < text.IndexOf("MiddlewarePredicate<global::Demo.Timing>", StringComparison.Ordinal), "the last registered wraps first, so the first registered is outermost");
        Assert.Contains("\"async\":true", GeneratorHarness.Generated(result, "CloudflareManifest.g.cs"));
        Assert.Contains("Create_Demo_Auth", GeneratorHarness.Generated(result, "ServiceFactory.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void A_conditional_or_duplicate_registration_is_CFW0010()
    {
        var conditional = GeneratorHarness.Run(Source.Replace("builder.UseMiddleware<Timing>();", "if (args.Length == 0) builder.UseMiddleware<Timing>();").Replace("Configure()", "Configure(string[] args)"));
        Assert.Contains("CFW0010", GeneratorHarness.GeneratorErrorIds(conditional));
        var duplicate = GeneratorHarness.Run(Source.Replace("builder.UseWhen<Auth>(ctx => ctx.IsHttp);", "builder.UseMiddleware<Timing>();"));
        Assert.Contains("CFW0010", GeneratorHarness.GeneratorErrorIds(duplicate));
    }

    [Fact]
    public void Returning_a_POCO_writes_JSON_and_needs_a_context_for_the_type()
    {
        const string Poco = """
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            namespace Demo;
            public sealed record Stats(int N);
            public class H
            {
                [CloudflareWorker("S")] public Task<Stats> S([HttpRoute("GET", "s")] WorkerRequest r) => Task.FromResult(new Stats(1));
                [CloudflareWorker("T")] public Stats T([HttpRoute("GET", "t")] WorkerRequest r) => new Stats(2);
            }
            """;
        var covered = GeneratorHarness.Run(Poco + Ctx.Context("Json", "Demo.Stats"));
        Assert.True(GeneratorHarness.GeneratorErrorIds(covered).Length == 0, GeneratorHarness.DescribeErrors(covered));
        Assert.Contains("WriteAsJson<global::Demo.Stats>", GeneratorHarness.Generated(covered, "CloudflareDispatcher.g.cs"));
        var problems = GeneratorHarness.CompileProblems(covered);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
        var uncovered = GeneratorHarness.Run(Poco);
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(uncovered));
    }
}
