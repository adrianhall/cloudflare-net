using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Cloudflare.Workers.CodeFixes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Text;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

/// <summary>AT-CFW0018 (US-GEN-06, Should): the porting analyzer and its rename fix.</summary>
[Trait("Suite", "AT-CFW0018")]
public class PortingTests
{
    private static async Task<(IReadOnlyList<Diagnostic> Diagnostics, Document Document)> Analyze(string source)
    {
        var workspace = new AdhocWorkspace();
        var project = workspace.AddProject(ProjectInfo.Create(ProjectId.CreateNewId(), VersionStamp.Create(), "T", "T", LanguageNames.CSharp)
            .WithCompilationOptions(new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .WithParseOptions(new CSharpParseOptions(LanguageVersion.Preview))
            .WithMetadataReferences(GeneratorHarness.References));
        var document = project.AddDocument("Source0.cs", SourceText.From(source));
        var compilation = (await document.Project.GetCompilationAsync())!;
        var all = await compilation.WithAnalyzers([new PortingAnalyzer()], GeneratorHarness.Options()).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(all, d => d.Id == "AD0001");
        return (all.Where(d => d.Id == "CFW0018").OrderBy(d => d.Location.SourceSpan.Start).ToList(), document);
    }

    private const string Azure = """
        using System;
        public class FunctionAttribute : Attribute { public FunctionAttribute(string n) { } }
        public class HttpTriggerAttribute : Attribute { public HttpTriggerAttribute(string a, string m) { } }
        public class FunctionContext { }
        public class HttpRequestData { }
        public class HttpResponseData { }
        public class QueueTriggerAttribute : Attribute { public QueueTriggerAttribute(string q) { } }
        public class TimerTriggerAttribute : Attribute { public TimerTriggerAttribute(string c) { } }
        public class FunctionsApplication { }
        """;

    [Fact]
    public async Task Azure_names_are_flagged_without_the_Azure_packages_and_carry_the_Cloudflare_name()
    {
        // Nothing declares these names: they are unresolved, and matched by name.
        var (diagnostics, _) = await Analyze("""
            public class C
            {
                [Function("Hello")]
                public HttpResponseData Run([HttpTrigger("anon", "get")] HttpRequestData req, FunctionContext ctx) => null!;
                [Function("Q")] public void Q([QueueTrigger("jobs")] string m) { }
                [Function("T")] public void T([TimerTrigger("0 0 2 * * *")] object t) { }
                public object App() => FunctionsApplication.CreateBuilder();
            }
            """);
        var to = diagnostics.Select(d => d.Properties["to"]).ToArray();
        Assert.Equal(["CloudflareWorker", "WorkerResponse", "HttpRoute", "WorkerRequest", "WorkerContext", "CloudflareWorker", "QueueConsumer", "CloudflareWorker", "CronTrigger", "WorkerApplication"], to);
        Assert.Contains("is an Azure Functions name; the Cloudflare name is 'WorkerResponse'", diagnostics[1].GetMessage());
    }

    [Fact]
    public async Task A_type_of_the_projects_own_with_an_Azure_name_is_left_alone()
    {
        var (diagnostics, _) = await Analyze(Azure + "\npublic class C { public FunctionContext F(HttpRequestData r) => null!; }");
        Assert.Empty(diagnostics);
    }

    [Fact]
    public async Task Names_that_only_look_alike_are_not_flagged()
    {
        var (diagnostics, _) = await Analyze("public class C { public int Function; public int M() { var HttpTrigger = 1; return Function + HttpTrigger; } }");
        Assert.Empty(diagnostics);
    }

    [Fact]
    public async Task The_fix_renames_every_name_and_keeps_the_Attribute_suffix_where_it_was_written()
    {
        var source = "public class C { [FunctionAttribute(\"A\")] public HttpResponseData Run(HttpRequestData req) => null!; }";
        var (diagnostics, document) = await Analyze(source);
        Assert.Equal(3, diagnostics.Count);
        var current = document;
        for (var i = 0; i < 3; i++)
        {
            var d = (await (await current.Project.GetCompilationAsync())!.WithAnalyzers([new PortingAnalyzer()], GeneratorHarness.Options()).GetAnalyzerDiagnosticsAsync()).First(x => x.Id == "CFW0018");
            var actions = new List<CodeAction>();
            await new PortingCodeFixProvider().RegisterCodeFixesAsync(new CodeFixContext(current, d, (a, _) => actions.Add(a), CancellationToken.None));
            var ops = await actions.Single().GetOperationsAsync(CancellationToken.None);
            current = ops.OfType<ApplyChangesOperation>().Single().ChangedSolution.GetDocument(current.Id)!;
        }

        Assert.Equal("public class C { [CloudflareWorkerAttribute(\"A\")] public WorkerResponse Run(WorkerRequest req) => null!; }", (await current.GetTextAsync()).ToString());
    }
}
