using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Cloudflare.Workers.CodeFixes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Text;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

/// <summary>The CFW0004 code fix (US-TRG-01): runs the real provider over the real generator diagnostic in an AdhocWorkspace and applies what it offers.</summary>
[Trait("Suite", "AT-CFW0004")]
public class CronCodeFixTests
{
    private static string Source(string cron) => $$"""
        using System.Threading.Tasks;
        using Cloudflare.Workers;
        public class H { [CloudflareWorker("Tick")] public Task Tick([CronTrigger("{{cron}}")] CronContext c) => Task.CompletedTask; }
        """;

    private sealed record Offer(string Title, string FixedSource, string DiagnosticText);

    private static async Task<(Diagnostic? Diagnostic, IReadOnlyList<Offer> Offers)> Run(string source)
    {
        using var workspace = new AdhocWorkspace();
        var project = workspace.AddProject(ProjectInfo.Create(ProjectId.CreateNewId(), VersionStamp.Create(), "TestWorker", "TestWorker", LanguageNames.CSharp)
            .WithCompilationOptions(new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .WithParseOptions(new CSharpParseOptions(LanguageVersion.Preview))
            .WithMetadataReferences(GeneratorHarness.References));
        var document = project.AddDocument("Source0.cs", SourceText.From(source));
        var compilation = (await document.Project.GetCompilationAsync())!;
        var driver = GeneratorHarness.CreateDriver().RunGenerators(compilation);
        var diagnostic = driver.GetRunResult().Diagnostics.FirstOrDefault(d => d.Id == "CFW0004");
        var offers = new List<Offer>();
        if (diagnostic is null) return (null, offers);
        var actions = new List<CodeAction>();
        await new CronCodeFixProvider().RegisterCodeFixesAsync(new CodeFixContext(document, diagnostic, (a, _) => actions.Add(a), CancellationToken.None));
        foreach (var action in actions)
        {
            var operations = await action.GetOperationsAsync(CancellationToken.None);
            var changed = operations.OfType<ApplyChangesOperation>().Single().ChangedSolution.GetDocument(document.Id)!;
            offers.Add(new Offer(action.Title, (await changed.GetTextAsync()).ToString(), source.Substring(diagnostic.Location.SourceSpan.Start, diagnostic.Location.SourceSpan.Length)));
        }

        return (diagnostic, offers);
    }

    [Theory]
    [InlineData("0 0 2 * * *", "0 2 * * *", "Remove the seconds field")]
    [InlineData("00 */5 * * * *", "*/5 * * * *", "Remove the seconds field")]
    [InlineData("0 30 4 1,15 * MON-FRI", "30 4 1,15 * MON-FRI", "Remove the seconds field")]
    [InlineData("@hourly", "0 * * * *", "Replace '@hourly' with '0 * * * *'")]
    [InlineData("@daily", "0 0 * * *", "Replace '@daily' with '0 0 * * *'")]
    [InlineData("@midnight", "0 0 * * *", "Replace '@midnight' with '0 0 * * *'")]
    [InlineData("@weekly", "0 0 * * SUN", "Replace '@weekly' with '0 0 * * SUN'")]
    [InlineData("@monthly", "0 0 1 * *", "Replace '@monthly' with '0 0 1 * *'")]
    [InlineData("@yearly", "0 0 1 1 *", "Replace '@yearly' with '0 0 1 1 *'")]
    [InlineData("@annually", "0 0 1 1 *", "Replace '@annually' with '0 0 1 1 *'")]
    [InlineData("@DAILY", "0 0 * * *", "Replace '@DAILY' with '0 0 * * *'")]
    public async Task A_mistake_with_an_exact_equivalent_offers_one_fix_that_replaces_the_literal_and_leaves_the_rest_of_the_file_alone(string cron, string expected, string title)
    {
        var source = Source(cron);
        var (diagnostic, offers) = await Run(source);
        Assert.NotNull(diagnostic);
        Assert.Equal("CFW0004", diagnostic.Id);
        var offer = Assert.Single(offers);
        Assert.Equal(title, offer.Title);
        Assert.Equal($"\"{cron}\"", offer.DiagnosticText); // the diagnostic points at the string literal
        Assert.Equal(source.Replace($"\"{cron}\"", $"\"{expected}\""), offer.FixedSource);
        // The fixed file has no CFW0004 left.
        var (after, _) = await Run(offer.FixedSource);
        Assert.Null(after);
    }

    [Theory]
    [InlineData("*/5 * * * * *")]
    [InlineData("30 0 2 * * *")]
    [InlineData("@reboot")]
    [InlineData("@every 5m")]
    [InlineData("0 0 2 * * * 2026")]
    [InlineData("60 * * * *")]
    [InlineData("* * * *")]
    [InlineData("0 0 0 2 * * *")]
    public async Task A_mistake_without_an_exact_equivalent_is_reported_but_offers_no_fix(string cron)
    {
        var (diagnostic, offers) = await Run(Source(cron));
        Assert.NotNull(diagnostic);
        Assert.Empty(offers);
    }

    [Fact]
    public async Task A_valid_expression_has_no_diagnostic_and_so_no_fix()
    {
        var (diagnostic, offers) = await Run(Source("0 2 * * *"));
        Assert.Null(diagnostic);
        Assert.Empty(offers);
    }

    [Fact]
    public void The_provider_fixes_only_CFW0004_and_supports_fix_all_in_a_batch()
    {
        var provider = new CronCodeFixProvider();
        Assert.Equal(["CFW0004"], provider.FixableDiagnosticIds);
        Assert.NotNull(provider.GetFixAllProvider());
    }

    [Theory]
    [InlineData("0 0 2 * * *", "0 2 * * *")]
    [InlineData("@daily", "0 0 * * *")]
    [InlineData("  @hourly  ", "0 * * * *")]
    public void Suggest_gives_the_5_field_equivalent(string cron, string expected) => Assert.Equal(expected, CronValidator.Suggest(cron)?.Fixed);

    [Theory]
    [InlineData("")]
    [InlineData(null)]
    [InlineData("0 * * * *")]
    [InlineData("1 0 0 * * *")]
    [InlineData("0 0 0 0 0 0")]
    [InlineData("@nope")]
    public void Suggest_gives_nothing_when_there_is_no_exact_equivalent(string? cron) => Assert.Null(CronValidator.Suggest(cron));
}
