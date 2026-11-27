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

/// <summary>AT-CFW0002 code fix (US-WF-07): wraps a non-deterministic expression of a workflow in a step.</summary>
[Trait("Suite", "AT-CFW0002")]
public class StepWrapCodeFixTests
{
    private const string Header = """
        using System;
        using System.Threading.Tasks;
        using Cloudflare.Workers;
        using Cloudflare.Workers.Workflows;
        namespace Demo;
        [Workflow]
        public partial class W : Workflow<int, int>
        {
        """;

    private static string Source(string body, string signature = "public override async Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step)") =>
        $"{Header}\n    {signature}\n    {{\n        {body}\n        return 0;\n    }}\n}}\n";

    private static async Task<(IReadOnlyList<Diagnostic> Diagnostics, string? Fixed)> Run(string source)
    {
        using var workspace = new AdhocWorkspace();
        var project = workspace.AddProject(ProjectInfo.Create(ProjectId.CreateNewId(), VersionStamp.Create(), "TestWorker", "TestWorker", LanguageNames.CSharp)
            .WithCompilationOptions(new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .WithParseOptions(new CSharpParseOptions(LanguageVersion.Preview))
            .WithMetadataReferences(GeneratorHarness.References));
        var document = project.AddDocument("Source0.cs", SourceText.From(source));
        var compilation = (await document.Project.GetCompilationAsync())!;
        var diagnostics = (await compilation.WithAnalyzers([new WorkflowAnalyzer()]).GetAnalyzerDiagnosticsAsync()).Where(d => d.Id == "CFW0002").ToList();
        if (diagnostics.Count == 0) return (diagnostics, null);
        var actions = new List<CodeAction>();
        await new StepWrapCodeFixProvider().RegisterCodeFixesAsync(new CodeFixContext(document, diagnostics[0], (a, _) => actions.Add(a), CancellationToken.None));
        if (actions.Count == 0) return (diagnostics, null);
        var operations = await actions.Single().GetOperationsAsync(CancellationToken.None);
        var changed = operations.OfType<ApplyChangesOperation>().Single().ChangedSolution.GetDocument(document.Id)!;
        return (diagnostics, (await changed.GetTextAsync()).ToString());
    }

    [Theory]
    [InlineData("var id = Guid.NewGuid();", "var id = await step.DoAsync(\"guid-new-guid\", () => Task.FromResult(Guid.NewGuid()));")]
    [InlineData("var now = DateTime.UtcNow;", "var now = await step.DoAsync(\"date-time-utc-now\", () => Task.FromResult(DateTime.UtcNow));")]
    [InlineData("var at = DateTimeOffset.UtcNow;", "var at = await step.DoAsync(\"date-time-offset-utc-now\", () => Task.FromResult(DateTimeOffset.UtcNow));")]
    [InlineData("var text = Guid.NewGuid().ToString(\"N\");", "var text = (await step.DoAsync(\"guid-new-guid\", () => Task.FromResult(Guid.NewGuid()))).ToString(\"N\");")]
    public async Task A_value_is_wrapped_in_a_step_with_a_name_derived_from_it(string code, string expected)
    {
        var (_, fixedSource) = await Run(Source(code));
        Assert.Equal(Source(expected), fixedSource);
        var (after, _) = await Run(fixedSource!);
        Assert.Empty(after);
    }

    [Fact]
    public async Task The_name_is_made_unique_when_the_derived_name_is_taken()
    {
        var (_, fixedSource) = await Run(Source("var a = await step.DoAsync(\"guid-new-guid\", () => Task.FromResult(1)); var id = Guid.NewGuid();"));
        Assert.Contains("\"guid-new-guid-2\"", fixedSource);
    }

    [Fact]
    public async Task Fix_all_in_a_document_wraps_every_occurrence_with_its_own_name()
    {
        var source = Source("var a = Guid.NewGuid(); var b = Guid.NewGuid();");
        var (diagnostics, once) = await Run(source);
        Assert.Equal(2, diagnostics.Count);
        Assert.Contains("\"guid-new-guid\"", once);
        var (remaining, twice) = await Run(once!);
        Assert.Single(remaining);
        Assert.Contains("\"guid-new-guid-2\"", twice);
    }

    [Theory]
    [InlineData("await Task.Delay(10);")]
    [InlineData("var r = new Random();")]
    [InlineData("var n = Random.Shared.Next();")]
    public async Task No_fix_is_offered_where_wrapping_would_not_be_valid(string code)
    {
        var (diagnostics, fixedSource) = await Run(Source(code));
        Assert.NotEmpty(diagnostics);
        Assert.Null(fixedSource);
    }

    [Fact]
    public async Task No_fix_is_offered_in_a_method_that_is_not_async()
    {
        var source = $"{Header}\n    public override Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step)\n    {{\n        var id = Guid.NewGuid();\n        return Task.FromResult(0);\n    }}\n}}\n";
        var (diagnostics, fixedSource) = await Run(source);
        Assert.NotEmpty(diagnostics);
        Assert.Null(fixedSource);
    }
}
