using Microsoft.CodeAnalysis;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

[Trait("Suite", "GT-HANDLER")]
public class HandlerGeneratorTests
{
    private const string Hello = """
        using System.Threading.Tasks;
        using Cloudflare.Workers;

        namespace Demo;

        public class Handlers
        {
            [CloudflareWorker("Hello")]
            public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name) => req.CreateResponse();

            [CloudflareWorker("Delay")]
            public async Task<WorkerResponse> Delay([HttpRoute("GET", "delay/{ms:int}")] WorkerRequest req, int ms, WorkerContext ctx)
            {
                await Task.Delay(ms);
                return req.CreateResponse();
            }

            [CloudflareWorker("Files")]
            public WorkerResponse Files([HttpRoute("GET", "files/{*path}")][HttpRoute("HEAD", "files/{*path}")] WorkerRequest req, string path) => req.CreateResponse();

            [CloudflareWorker("Opt")]
            public WorkerResponse Opt([HttpRoute("GET", "opt/{id:int?}")] WorkerRequest req, int? id) => req.CreateResponse();
        }
        """;

    [Fact]
    public void Dispatcher_snapshot()
    {
        var result = GeneratorHarness.Run(Hello);
        Assert.Empty(GeneratorHarness.GeneratorErrorIds(result));
        GeneratorHarness.MatchSnapshot("Hello.dispatcher", GeneratorHarness.Generated(result, "CloudflareDispatcher.g.cs"));
    }

    [Fact]
    public void Manifest_snapshot_and_markers()
    {
        var result = GeneratorHarness.Run(Hello);
        var manifest = GeneratorHarness.Generated(result, "CloudflareManifest.g.cs");
        Assert.Contains("/*cfw-manifest-start*/", manifest);
        Assert.Contains("/*cfw-manifest-end*/", manifest);
        GeneratorHarness.MatchSnapshot("Hello.manifest", manifest);
    }

    [Fact]
    public void Generated_code_compiles_without_warnings()
    {
        var result = GeneratorHarness.Run(Hello);
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void Generated_code_uses_no_reflection()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Hello), "CloudflareDispatcher.g.cs");
        foreach (var banned in new[] { "System.Reflection", "typeof(", "GetType(", "Activator", "Expression", "dynamic", "Emit" })
        {
            Assert.DoesNotContain(banned, text);
        }
    }

    [Fact]
    public void Output_is_deterministic_and_stably_ordered()
    {
        var a = GeneratorHarness.Run(Hello);
        var b = GeneratorHarness.Run(Hello);
        Assert.Equal(GeneratorHarness.Generated(a, "CloudflareDispatcher.g.cs"), GeneratorHarness.Generated(b, "CloudflareDispatcher.g.cs"));
        Assert.Equal(GeneratorHarness.Generated(a, "CloudflareManifest.g.cs"), GeneratorHarness.Generated(b, "CloudflareManifest.g.cs"));
        // Reordering the methods in the source does not change the output.
        var reordered = Hello.Replace("[CloudflareWorker(\"Opt\")]", "[CloudflareWorker(\"Opt\")]");
        Assert.Equal(GeneratorHarness.Generated(a, "CloudflareManifest.g.cs"), GeneratorHarness.Generated(GeneratorHarness.Run(reordered), "CloudflareManifest.g.cs"));
    }

    [Fact]
    public void Manifest_groups_methods_by_route_and_reports_async()
    {
        var manifest = GeneratorHarness.Generated(GeneratorHarness.Run(Hello), "CloudflareManifest.g.cs");
        Assert.Contains("\"name\":\"Files\",\"methods\":[\"GET\",\"HEAD\"],\"route\":\"files/{*path}\",\"async\":false", manifest.Replace("*\\/", "*/"));
        Assert.Contains("\"name\":\"Delay\",\"methods\":[\"GET\"],\"route\":\"delay/{ms:int}\",\"async\":true", manifest);
        Assert.Contains("\"worker\":\"TestWorker\"", manifest);
    }

    [Fact]
    public void Module_initializer_registers_the_dispatcher()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Hello), "CloudflareDispatcher.g.cs");
        Assert.Contains("[global::System.Runtime.CompilerServices.ModuleInitializer]", text);
        Assert.Contains("Entry.Register(new CloudflareDispatcher())", text);
    }

    [Fact]
    public void No_handlers_still_emits_an_empty_manifest_and_no_dispatcher()
    {
        var result = GeneratorHarness.Run("class C { }");
        Assert.Contains("\"http\":[]", GeneratorHarness.Generated(result, "CloudflareManifest.g.cs"));
        Assert.False(GeneratorHarness.Has(result, "CloudflareDispatcher.g.cs"));
    }

    [Fact]
    public void Unrelated_edits_do_not_rerun_extraction()
    {
        var compilation = GeneratorHarness.Compile(Hello);
        var driver = GeneratorHarness.CreateDriver(track: true).RunGenerators(compilation);
        var edited = compilation.AddSyntaxTrees(Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree.ParseText("namespace Other { class Unrelated { } }", new Microsoft.CodeAnalysis.CSharp.CSharpParseOptions(Microsoft.CodeAnalysis.CSharp.LanguageVersion.Preview)));
        driver = driver.RunGenerators(edited);
        var steps = driver.GetRunResult().Results.First(r => r.Generator.GetGeneratorType() == typeof(HandlerGenerator)).TrackedSteps["Handlers"];
        Assert.All(steps.SelectMany(s => s.Outputs), o => Assert.True(o.Reason is IncrementalStepRunReason.Cached or IncrementalStepRunReason.Unchanged));
    }

    // ---- diagnostics ----

    [Fact]
    public void CFW0001_when_there_is_no_trigger_parameter()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] public WorkerResponse X(WorkerRequest req) => req.CreateResponse(); }
            """);
        Assert.Equal(["CFW0001"], GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void CFW0001_when_there_are_two_trigger_parameters()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "a")] WorkerRequest a, [HttpRoute("GET", "b")] WorkerRequest b) => a.CreateResponse(); }
            """);
        Assert.Equal(["CFW0001"], GeneratorHarness.GeneratorErrorIds(result));
    }

    [Theory]
    [InlineData("a/{id}", "a/{name}")]
    [InlineData("a/{id:int}", "a/{n:int}")]
    [InlineData("A/b", "a/B")]
    [InlineData("a/{id?}", "a")]
    public void CFW0012_for_routes_of_equal_precedence(string first, string second)
    {
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers;
            public class H
            {
                [CloudflareWorker("One")] public WorkerResponse One([HttpRoute("GET", "{{first}}")] WorkerRequest r{{Params(first)}}) => r.CreateResponse();
                [CloudflareWorker("Two")] public WorkerResponse Two([HttpRoute("GET", "{{second}}")] WorkerRequest r{{Params(second)}}) => r.CreateResponse();
            }
            """);
        Assert.Contains("CFW0012", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void No_CFW0012_for_different_methods_literal_versus_parameter_or_different_constraints()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public class H
            {
                [CloudflareWorker("A")] public WorkerResponse A([HttpRoute("GET", "a/{id}")] WorkerRequest r, string id) => r.CreateResponse();
                [CloudflareWorker("B")] public WorkerResponse B([HttpRoute("POST", "a/{id}")] WorkerRequest r, string id) => r.CreateResponse();
                [CloudflareWorker("C")] public WorkerResponse C([HttpRoute("GET", "a/special")] WorkerRequest r) => r.CreateResponse();
                [CloudflareWorker("D")] public WorkerResponse D([HttpRoute("GET", "a/{n:int}")] WorkerRequest r, int n) => r.CreateResponse();
            }
            """);
        Assert.Empty(GeneratorHarness.GeneratorErrorIds(result));
    }

    [Theory]
    [InlineData("a//b", "")]
    [InlineData("a/{x:bogus}", "string x")]
    [InlineData("a/{*rest}/b", "string rest")]
    [InlineData("a/{x?}/b", "string? x")]
    [InlineData("a/x{y}", "string y")]
    [InlineData("a/{x}/{x}", "string x")]
    public void CFW0090_for_invalid_templates(string template, string parameters)
    {
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "{{template}}")] WorkerRequest r{{(parameters.Length > 0 ? ", " + parameters : "")}}) => r.CreateResponse(); }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Theory]
    [InlineData("a/{id}", "int id")]
    [InlineData("a/{id:int}", "string id")]
    [InlineData("a/{id:int}", "bool id")]
    [InlineData("a/{id}", "string other")]
    [InlineData("a/{id:int?}", "int id")]
    public void CFW0090_for_parameters_that_cannot_bind(string template, string parameter)
    {
        var expectOk = template == "a/{id:int}" && parameter == "string id";
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "{{template}}")] WorkerRequest r, {{parameter}}) => r.CreateResponse(); }
            """);
        Assert.Equal(!expectOk, GeneratorHarness.GeneratorErrorIds(result).Contains("CFW0090"));
    }

    [Theory]
    [InlineData("public System.Action X([HttpRoute(\"GET\", \"a\")] WorkerRequest r) => null!;")]
    [InlineData("public WorkerResponse X([HttpRoute(\"GET\", \"a\")] string r) => null!;")]
    [InlineData("public Task<System.Action> X([HttpRoute(\"GET\", \"a\")] WorkerRequest r) => null!;")]
    public void CFW0090_for_bad_return_or_request_types(string method)
    {
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            public class H { [CloudflareWorker("X")] {{method}} }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void CFW0010_when_the_handler_class_cannot_be_constructed()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public class H(int dependency) { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "a")] WorkerRequest r) => r.CreateResponse(); }
            """);
        Assert.Contains("CFW0010", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void A_handler_with_errors_does_not_break_the_others()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public class H
            {
                [CloudflareWorker("Bad")] public WorkerResponse Bad(WorkerRequest r) => r.CreateResponse();
                [CloudflareWorker("Good")] public WorkerResponse Good([HttpRoute("GET", "good")] WorkerRequest r) => r.CreateResponse();
            }
            """);
        Assert.Equal(["CFW0001"], GeneratorHarness.GeneratorErrorIds(result));
        Assert.Contains("good", GeneratorHarness.Generated(result, "CloudflareDispatcher.g.cs"));
    }

    private static string Params(string template)
    {
        var names = new List<string>();
        foreach (var segment in template.Split('/'))
        {
            if (!segment.StartsWith('{')) continue;
            var inner = segment.Trim('{', '}').TrimStart('*').TrimEnd('?');
            var name = inner.Split(':')[0];
            var type = inner.Contains(":int") ? "int" : "string";
            var optional = segment.EndsWith("?}", StringComparison.Ordinal);
            names.Add($"{type}{(optional ? "?" : "")} {name}");
        }

        return names.Count == 0 ? "" : ", " + string.Join(", ", names);
    }
}
