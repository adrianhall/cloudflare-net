using System;
using System.Collections.Immutable;
using System.Composition;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.CodeFixes;

/// <summary>
/// Fix for <c>CFW0018</c> (US-GEN-06): renames the Azure Functions name to the Cloudflare name the diagnostic carries (an <c>Attribute</c> suffix is kept). Fix-all renames every
/// occurrence of the file or project. The arguments are not converted (that is deferred, IMP-66): a renamed <c>[HttpTrigger(...)]</c> still needs its <c>[HttpRoute("GET", "route")]</c> arguments.
/// </summary>
[ExportCodeFixProvider(LanguageNames.CSharp, Name = nameof(PortingCodeFixProvider)), Shared]
public sealed class PortingCodeFixProvider : CodeFixProvider
{
    /// <summary>The diagnostic this provider fixes.</summary>
    public const string DiagnosticId = "CFW0018";

    /// <inheritdoc/>
    public override ImmutableArray<string> FixableDiagnosticIds => [DiagnosticId];

    /// <inheritdoc/>
    public override FixAllProvider GetFixAllProvider() => WellKnownFixAllProviders.BatchFixer;

    /// <inheritdoc/>
    public override async Task RegisterCodeFixesAsync(CodeFixContext context)
    {
        var diagnostic = context.Diagnostics[0];
        if (!diagnostic.Properties.TryGetValue("to", out var to) || to is null) return;
        var root = await context.Document.GetSyntaxRootAsync(context.CancellationToken).ConfigureAwait(false);
        if (root?.FindNode(diagnostic.Location.SourceSpan, getInnermostNodeForTie: true) is not IdentifierNameSyntax name) return;
        context.RegisterCodeFix(
            CodeAction.Create($"Rename to '{to}'", ct => Rename(context.Document, name, to, ct), equivalenceKey: DiagnosticId + ":" + to),
            diagnostic);
    }

    private static async Task<Document> Rename(Document document, IdentifierNameSyntax name, string to, CancellationToken ct)
    {
        var root = await document.GetSyntaxRootAsync(ct).ConfigureAwait(false);
        var suffix = name.Identifier.ValueText.EndsWith("Attribute", StringComparison.Ordinal) ? "Attribute" : string.Empty;
        var renamed = name.WithIdentifier(SyntaxFactory.Identifier(to + suffix).WithTriviaFrom(name.Identifier));
        return document.WithSyntaxRoot(root!.ReplaceNode(name, renamed));
    }
}
