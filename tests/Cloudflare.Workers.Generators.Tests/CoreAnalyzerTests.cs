using System;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis.Diagnostics;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

/// <summary>AT-CFW0007, AT-CFW0008, AT-CFW0014, AT-CFW0015 and AT-CFW0016 (US-GEN-02): the core analyzers that look at ordinary code.</summary>
[Trait("Suite", "AT-CORE")]
public class CoreAnalyzerTests
{
    private static async Task<string[]> Analyze(string members, string usings = "")
    {
        var compilation = GeneratorHarness.Compile($$"""
            using System;
            using System.Collections.Generic;
            using System.Threading;
            using System.Threading.Tasks;
            {{usings}}
            namespace Demo;
            public class C
            {
                {{members}}
            }
            """);
        var errors = compilation.GetDiagnostics().Where(d => d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error).Select(d => d.ToString()).ToArray();
        Assert.Empty(errors);
        var diagnostics = await compilation.WithAnalyzers([new CoreAnalyzer()], GeneratorHarness.Options()).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return diagnostics.Select(d => d.Id + ":" + d.Severity).OrderBy(x => x, StringComparer.Ordinal).ToArray();
    }

    // ---- CFW0007

    [Theory]
    [InlineData("int M(Task<int> t) => t.Result;")]
    [InlineData("void M(Task t) { t.Wait(); }")]
    [InlineData("void M(Task[] t) { Task.WaitAll(t); }")]
    [InlineData("void M(Task[] t) { Task.WaitAny(t); }")]
    [InlineData("int M(ValueTask<int> t) => t.Result;")]
    [InlineData("void M(Task t) { t.GetAwaiter().GetResult(); }")]
    [InlineData("int M(Task<int> t) => t.GetAwaiter().GetResult();")]
    [InlineData("void M() { Thread.Sleep(10); }")]
    public async Task CFW0007_flags_a_blocking_wait(string code)
    {
        Assert.Equal(["CFW0007:Error"], await Analyze(code));
    }

    [Theory]
    [InlineData("async Task<int> M(Task<int> a, Task<int> b) { await Task.WhenAll(a, b); return a.Result + b.Result; }")]
    [InlineData("async Task<int> M(Task<int> a) { await a; return a.Result; }")]
    [InlineData("async Task<int> M(Task<int> a) { await a.ConfigureAwait(false); return a.GetAwaiter().GetResult(); }")]
    [InlineData("async Task<int> M(Task<int> a, Task<int> b) { await Task.WhenAny(a, b); return a.Result; }")]
    public async Task CFW0007_accepts_a_result_read_after_the_task_was_awaited(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    [Theory]
    [InlineData("async Task<int> M(Task<int> a, Task<int> b) { await Task.WhenAll(a, b); return a.Result + Other().Result; } Task<int> Other() => Task.FromResult(1);")]
    [InlineData("async Task<int> M(Task<int> a, Task<int> b) { await a; return b.Result; }")]
    [InlineData("async Task<int> M(Task<int> a) { var r = a.Result; await a; return r; }")]
    [InlineData("async Task<int> M(Task<int> a, Task<int> b) { await Task.WhenAll(a); return b.GetAwaiter().GetResult(); }")]
    [InlineData("async Task M(Task a, Task b) { await a; b.Wait(); }")]
    public async Task CFW0007_still_flags_a_task_that_was_not_awaited_before(string code)
    {
        Assert.Equal(["CFW0007:Error"], await Analyze(code));
    }

    [Theory]
    [InlineData("async Task<int> M(Task<int> t) => await t;")]
    [InlineData("async Task M() { await Task.Delay(1); }")]
    [InlineData("int M(Lazy<int> l) => l.Value;")]
    [InlineData("string M(Holder r) => r.Result; public class Holder { public string Result => \"x\"; }")]
    public async Task CFW0007_accepts_awaiting_and_unrelated_Result_members(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    // ---- CFW0008

    [Theory]
    [InlineData("object M() => Type.GetType(\"System.String\");")]
    [InlineData("object M(Type t) => Activator.CreateInstance(t);")]
    [InlineData("T M<T>() where T : new() => Activator.CreateInstance<T>();")]
    [InlineData("object M() => System.Linq.Expressions.Expression.Lambda<Func<int>>(System.Linq.Expressions.Expression.Constant(1)).Compile();")]
    [InlineData("object M() => new System.Reflection.Emit.AssemblyBuilderAccess();", "System.Reflection.Emit")]
    public async Task CFW0008_flags_trim_unsafe_reflection_and_dynamic_code(string code, string? _ = null)
    {
        var result = await Analyze(code);
        Assert.Contains("CFW0008:Warning", result);
    }

    [Fact]
    public async Task CFW0008_accepts_typeof_and_direct_construction()
    {
        Assert.Empty(await Analyze("object M() => new List<int>(); Type N() => typeof(string); string O(object o) => o.GetType().Name;"));
    }

    // ---- CFW0014

    [Theory]
    [InlineData("static int s_count;")]
    [InlineData("public static string? Current;")]
    [InlineData("static readonly List<string> s_items = [];")]
    [InlineData("static readonly Dictionary<string, int> s_map = [];")]
    [InlineData("public static int Counter { get; set; }")]
    [InlineData("static readonly System.Text.StringBuilder s_text = new();")]
    [InlineData("[ThreadStatic] static int s_perThread;")]
    [InlineData("[ThreadStatic] public static string? Current;")]
    public async Task CFW0014_reports_mutable_static_state_as_information(string code)
    {
        Assert.Equal(["CFW0014:Info"], await Analyze(code));
    }

    [Theory]
    [InlineData("const int Limit = 3;")]
    [InlineData("static readonly int s_limit = 3;")]
    [InlineData("static readonly string s_name = \"x\";")]
    [InlineData("public static int Value { get; }")]
    [InlineData("public static int Private { get; private set; }")]
    [InlineData("int _instance;")]
    [InlineData("static readonly Dictionary<string, int>.KeyCollection? s_keys = null;")]
    public async Task CFW0014_accepts_constants_immutable_statics_and_instance_state(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    // ---- CFW0015

    [Theory]
    [InlineData("string apiKey = \"sk_live_51Habcdefghijklmnop\";")]
    [InlineData("const string Token = \"abcd1234efgh5678\";")]
    [InlineData("public string Password { get; } = \"hunter2hunter2\";")]
    [InlineData("void M() { var signingKey = \"0123456789abcdef\"; }")]
    [InlineData("string ApiKey = \"abcdefgh12345678\";")]
    [InlineData("string SecretKey = \"abcdefgh12345678\";")]
    [InlineData("string PrivateKey = \"abcdefgh12345678\";")]
    [InlineData("string AccessKey = \"abcdefgh12345678\";")]
    [InlineData("string GithubToken = \"abcdefgh12345678\";")]
    [InlineData("string DbPassword = \"abcdefgh12345678\";")]
    [InlineData("string ClientSecret = \"abcdefgh12345678\";")]
    [InlineData("string M() => Use(token: \"abcdefgh12345678\"); string Use(string token) => token;")]
    [InlineData("string x = \"8f3Kd92LmQp0ZxVb7TyUe1RwNs4Ag6Hj\";")]
    public async Task CFW0015_flags_a_possible_secret_literal(string code)
    {
        Assert.Equal(["CFW0015:Warning"], await Analyze(code));
    }

    [Theory]
    [InlineData("string url = \"https://api.example.com/v1/orders\";")]
    [InlineData("string apiKeyName = \"x\";")]
    [InlineData("string key = \"a key with spaces\";")]
    [InlineData("string route = \"orders/{id}/items\";")]
    [InlineData("string name = \"CloudflareWorkersDotNetSample\";")]
    [InlineData("string x = \"aaaaaaaaaaaaaaaaaaaaaaaaaaaa\";")]
    [InlineData("string key = \"\";")]
    [InlineData("string CacheKey = \"orders:list:v1:all\";")]
    [InlineData("string PrimaryKey = \"order_id_column\";")]
    [InlineData("string PartitionKey = \"tenant-partition\";")]
    [InlineData("string SortKey = \"created_at_desc\";")]
    [InlineData("string IdempotencyKey = \"checkout-session\";")]
    [InlineData("void M() { var key = \"0123456789abcdef\"; }")]
    [InlineData("string text = \"The quick brown fox jumps over the lazy dog\";")]
    public async Task CFW0015_accepts_urls_names_short_values_prose_and_low_entropy_text(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    // ---- CFW0016

    [Theory]
    [InlineData("object M() => new System.Net.Http.HttpClient();")]
    [InlineData("void M(System.Net.Http.HttpClient c) { c.Dispose(); }")]
    [InlineData("object M() => new Thread(() => { });")]
    [InlineData("void M(Thread t) { t.Start(); }")]
    [InlineData("void M() { ThreadPool.QueueUserWorkItem(_ => { }); }")]
    [InlineData("void M() { Parallel.For(0, 2, _ => { }); }")]
    public async Task CFW0016_flags_HttpClient_and_threading_apis(string code)
    {
        Assert.Contains("CFW0016:Warning", await Analyze(code));
    }

    [Fact]
    public async Task CFW0016_accepts_async_code_and_Task_Run()
    {
        Assert.Empty(await Analyze("async Task M() { await Task.Run(() => 1); await Task.Delay(1); }"));
    }

    [Fact]
    public void Every_diagnostic_has_a_help_link_and_a_page_in_docs_diagnostics()
    {
        var root = AppContext.BaseDirectory;
        while (root is not null && !System.IO.File.Exists(System.IO.Path.Combine(root, "Cloudflare.Workers.slnx"))) root = System.IO.Path.GetDirectoryName(root);
        Assert.NotNull(root);
        var descriptors = typeof(Descriptors).GetFields().Where(f => f.FieldType == typeof(Microsoft.CodeAnalysis.DiagnosticDescriptor)).Select(f => (Microsoft.CodeAnalysis.DiagnosticDescriptor)f.GetValue(null)!).ToList();
        Assert.True(descriptors.Count >= 20);
        foreach (var d in descriptors)
        {
            Assert.Equal($"docs/diagnostics/{d.Id}.md", d.HelpLinkUri);
            Assert.True(System.IO.File.Exists(System.IO.Path.Combine(root!, d.HelpLinkUri)), $"{d.HelpLinkUri} is missing");
        }
    }

    // ---- CFW0015 on [Var(Default = ...)]: the name rule applies to the decorated property

    [Theory]
    [InlineData("[Var(Default = \"x\")] public string AdminPassword { get; set; }")]
    [InlineData("[Var(Default = \"changeme\")] public string ApiKey { get; set; }")]
    [InlineData("[Var(Default = \"s3cr3t\")] public string ServiceToken { get; set; }")]
    [InlineData("[Var(Default = \"abc\", Name = \"DB_PASSWORD\")] public string Db { get; set; }", false)]
    [InlineData("[Var(Default = \"8f3Kd92LmQp0ZxVb7TyUe1RwNs4Ag6Hj\")] public string Greeting { get; set; }")]
    public async Task CFW0015_flags_a_secret_looking_default_of_a_Var_property(string code, bool expected = true)
    {
        var result = await Analyze(code, "using Cloudflare.Workers.Bindings;");
        Assert.Equal(expected ? ["CFW0015:Warning"] : [], result);
    }

    [Theory]
    [InlineData("[Var(Default = \"EUR\")] public string Currency { get; set; }")]
    [InlineData("[Var(Default = \"Hello\")] public string Greeting { get; set; }")]
    [InlineData("[Var(Default = \"orders:list:v1\")] public string CacheKey { get; set; }")]
    [InlineData("[Var(Default = \"\")] public string AdminPassword { get; set; }")]
    [InlineData("[Var(Default = \"https://api.example.com/v1\")] public string ApiUrl { get; set; }")]
    public async Task CFW0015_accepts_a_Var_default_of_an_ordinary_property(string code)
    {
        Assert.Empty(await Analyze(code, "using Cloudflare.Workers.Bindings;"));
    }

    // ---- structured literals are not secrets (the entropy rule)

    [Theory]
    [InlineData("string json = \"{\\\"title\\\":\\\"Buy milk 1x2y3z\\\"}\";")]
    [InlineData("string json = \"{\\\"id\\\":1,\\\"token\\\":null,\\\"x\\\":\\\"aB3dE5gH7jK9\\\"}\";")]
    [InlineData("string pair = \"customer:aB3dE5gH7jK9mN2pQ4rS6tU8\";")]
    [InlineData("string sentence = \"The order aB3dE5gH7jK9mN2pQ4rS6tU8 shipped\";")]
    [InlineData("string list = \"[1,2,3,aB3dE5gH7jK9mN2pQ4rS6tU8]\";")]
    [InlineData("string quoted = \"say \\\"aB3dE5gH7jK9mN2pQ4rS6tU8\\\"\";")]
    public async Task CFW0015_entropy_rule_accepts_json_like_and_structured_literals(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    [Fact]
    public async Task CFW0015_entropy_rule_still_flags_an_unstructured_random_token_and_a_named_secret_holding_json()
    {
        Assert.Equal(["CFW0015:Warning"], await Analyze("string x = \"8f3Kd92LmQp0ZxVb7TyUe1RwNs4Ag6Hj\";"));
        Assert.Equal(["CFW0015:Warning"], await Analyze("string Password = \"{\\\"hunter2\\\":1}\";"));
    }

    // ---- the Worker-only rules are reported only in a Worker project (build_property.CloudflareWorkerProject)

    private static async Task<string[]> AnalyzeAs(bool worker, string members)
    {
        var compilation = GeneratorHarness.Compile($$"""
            using System;
            using System.Collections.Generic;
            using System.Threading.Tasks;
            namespace Demo;
            public class C
            {
                {{members}}
            }
            """);
        var diagnostics = await compilation.WithAnalyzers([new CoreAnalyzer(), new PortingAnalyzer()], GeneratorHarness.Options(worker)).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return diagnostics.Select(d => d.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();
    }

    [Theory]
    [InlineData("int M(Task<int> t) => t.Result;", "CFW0007")]
    [InlineData("object M(Type t) => Activator.CreateInstance(t);", "CFW0008")]
    [InlineData("static int s_count;", "CFW0014")]
    [InlineData("string apiKey = \"sk_live_51Habcdefghijklmnop\";", "CFW0015")]
    [InlineData("object M() => new System.Net.Http.HttpClient();", "CFW0016")]
    [InlineData("object M(FunctionContext c) => c; class FunctionContext { }", null)]
    public async Task The_Worker_only_rules_are_reported_in_a_Worker_project_and_not_in_a_test_project_or_library(string code, string? id)
    {
        var worker = await AnalyzeAs(true, code);
        var library = await AnalyzeAs(false, code);
        if (id is not null) Assert.Contains(id, worker);
        Assert.Empty(library);
    }

    [Fact]
    public async Task CFW0018_is_reported_in_a_Worker_project_only()
    {
        var code = "public HttpResponseData Run(HttpRequestData req) => null!;";
        Assert.Contains("CFW0018", await AnalyzeAs(true, code));
        Assert.DoesNotContain("CFW0018", await AnalyzeAs(false, code));
    }

    [Fact]
    public async Task CFW0006_is_reported_in_a_Worker_project_only_the_other_generator_rules_in_both()
    {
        const string source = """
            public sealed record Thing(int X);
            public static class U { public static string S(Thing t) => System.Text.Json.JsonSerializer.Serialize(t); }
            """;
        Assert.Contains("CFW0006", GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(true, source)));
        Assert.DoesNotContain("CFW0006", GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(false, source)));
        // An attribute-driven rule (CFW0003: a [WorkerEnv] class must be partial) is reported in both kinds of project.
        const string notPartial = "using Cloudflare.Workers.Bindings; namespace Demo; [WorkerEnv] public class Env { }";
        Assert.Contains("CFW0003", GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(true, notPartial)));
        Assert.Contains("CFW0003", GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(false, notPartial)));
    }

    [Fact]
    public async Task The_workflow_determinism_rules_run_in_a_project_that_is_not_a_Worker_project_too()
    {
        var compilation = GeneratorHarness.Compile("""
            using System;
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            [Workflow]
            public partial class W : Workflow<int, int>
            {
                public override async Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step) { var g = Guid.NewGuid(); step.DoAsync("a", () => Task.FromResult(1)); return 0; }
            }
            """);
        var ids = (await compilation.WithAnalyzers([new WorkflowAnalyzer()], GeneratorHarness.Options(false)).GetAnalyzerDiagnosticsAsync()).Select(d => d.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        Assert.Equal(["CFW0002", "CFW0019"], ids);
    }

    // ---- CFW0006 in a class library that has handlers and no CloudflareWorkerProject (review fix)

    private const string LibraryWithHandlers = """
        using System.Text.Json;
        using System.Threading.Tasks;
        using Cloudflare.Workers;
        using Cloudflare.Workers.Bindings;
        namespace Demo;
        public sealed record Thing(int X);
        public sealed record Body(string Id);
        public class H
        {
            [CloudflareWorker("Get")] public Thing Get([HttpRoute("GET", "thing")] WorkerRequest r) => new(1);
            [CloudflareWorker("Post")] public async Task<WorkerResponse> Post([HttpRoute("POST", "thing")] WorkerRequest r) { var b = await r.ReadFromJsonAsync<Body>(); return r.CreateResponse(); }
            public string Reflect(Thing t) => JsonSerializer.Serialize(t);
        }
        """;

    [Fact]
    public void CFW0006_for_a_type_no_context_covers_is_reported_in_a_class_library_without_the_property_and_the_reflection_overload_is_not()
    {
        var library = GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(false, LibraryWithHandlers), Microsoft.CodeAnalysis.DiagnosticSeverity.Error);
        Assert.Equal(["CFW0006", "CFW0006"], library); // the handler's return type and ReadFromJsonAsync<Body>: the SDK's own APIs; not the JsonSerializer.Serialize reflection call
        var worker = GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(true, LibraryWithHandlers), Microsoft.CodeAnalysis.DiagnosticSeverity.Error);
        Assert.Equal(["CFW0006", "CFW0006", "CFW0006"], worker); // plus the reflection call
    }

    [Fact]
    public void CFW0006_stays_quiet_in_a_class_library_when_the_types_are_covered()
    {
        var covered = LibraryWithHandlers.Replace("public string Reflect(Thing t) => JsonSerializer.Serialize(t);", string.Empty).Replace("public class H", "[System.Text.Json.Serialization.JsonSerializable(typeof(Thing))] [System.Text.Json.Serialization.JsonSerializable(typeof(Body))] public partial class Ctx : System.Text.Json.Serialization.JsonSerializerContext { }\npublic class H");
        Assert.Empty(GeneratorHarness.DiagnosticIds(GeneratorHarness.RunAs(false, covered), Microsoft.CodeAnalysis.DiagnosticSeverity.Error));
    }

    // ---- CFW0021: SDK attributes in a project that is not a Worker project

    private static async Task<string[]> ScopeInfo(bool worker, string source)
    {
        var compilation = GeneratorHarness.Compile(source);
        var diagnostics = await compilation.WithAnalyzers([new WorkerScopeAnalyzer()], GeneratorHarness.Options(worker)).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        Assert.All(diagnostics, d => Assert.Equal(Microsoft.CodeAnalysis.DiagnosticSeverity.Info, d.Severity));
        return diagnostics.Select(d => d.Id + ":" + d.GetMessage()).ToArray();
    }

    [Theory]
    [InlineData("using Cloudflare.Workers; namespace Demo; public class H { [CloudflareWorker(\"A\")] public WorkerResponse A([HttpRoute(\"GET\", \"a\")] WorkerRequest r) => r.CreateResponse(); [CloudflareWorker(\"B\")] public WorkerResponse B([HttpRoute(\"GET\", \"b\")] WorkerRequest r) => r.CreateResponse(); }", "a [CloudflareWorker] handler")]
    [InlineData("using Cloudflare.Workers.DurableObjects; namespace Demo; [DurableObject] public partial class C(DurableObjectState s) : DurableObject(s) { }", "a [DurableObject] class")]
    [InlineData("using System.Threading.Tasks; using Cloudflare.Workers; using Cloudflare.Workers.Workflows; namespace Demo; [Workflow] public partial class W : Workflow<int, int> { public override Task<int> RunAsync(WorkflowEvent<int> e, WorkflowStep s) => Task.FromResult(0); }", "a [Workflow] class")]
    public async Task CFW0021_is_reported_once_in_a_project_that_is_not_a_Worker_project_and_names_the_property_to_opt_in(string source, string what)
    {
        var info = Assert.Single(await ScopeInfo(false, source));
        Assert.StartsWith("CFW0021:", info);
        Assert.Contains(what, info);
        Assert.Contains("<CloudflareWorkerProject>true</CloudflareWorkerProject>", info);
        Assert.Empty(await ScopeInfo(true, source));
    }

    [Fact]
    public async Task CFW0021_is_not_reported_where_no_SDK_attribute_is_used()
    {
        Assert.Empty(await ScopeInfo(false, "namespace Demo; public class Plain { public int M() => 1; }"));
        Assert.Empty(await ScopeInfo(false, "using Cloudflare.Workers.Bindings; namespace Demo; [WorkerEnv] public partial class Env { }"));
    }
}
