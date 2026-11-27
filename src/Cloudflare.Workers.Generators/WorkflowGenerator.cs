using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record WorkflowSpec(
    string FullName,
    string Name,
    string WorkflowName,
    string? InputType,
    string? OutputType,
    bool InputPrimitive,
    bool OutputPrimitive,
    EquatableArray<CtorParam> Constructor,
    bool HasConstructor,
    EquatableArray<DiagnosticSpec> Diagnostics);

/// <summary>
/// Generates, for <c>[Workflow]</c> classes (spec §7.6, DEC-08): the dispatcher the host calls (construction by type id, with the <c>Env</c> class, <c>ILogger&lt;T&gt;</c>,
/// <c>IFetch</c> or <c>TimeProvider</c> taken by the constructor, DEC-72) and the manifest entries. The run itself (payload and output JSON) is the base class's.
/// </summary>
[Generator]
internal sealed class WorkflowGenerator : IIncrementalGenerator
{
    internal const string AttributeName = "Cloudflare.Workers.Workflows.WorkflowAttribute";

    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var workflows = context.SyntaxProvider
            .ForAttributeWithMetadataName(AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => Extract(ctx, ct))
            .WithTrackingName("Workflows")
            .Collect();
        var env = context.SyntaxProvider
            .ForAttributeWithMetadataName(EnvGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, _) => ((INamedTypeSymbol)ctx.TargetSymbol).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat))
            .Collect();
        context.RegisterSourceOutput(workflows.Combine(env), static (spc, input) => Emit(spc, input.Left, input.Right));
    }

    /// <summary>The valid classes in a stable order; the type id of the host is the index.</summary>
    internal static List<WorkflowSpec> Ordered(ImmutableArray<WorkflowSpec> specs) => specs.Where(s => s.Diagnostics.Length == 0).OrderBy(s => s.FullName, StringComparer.Ordinal).ToList();

    internal static WorkflowSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        _ = ct;
        var type = (INamedTypeSymbol)ctx.TargetSymbol;
        var syntax = (ClassDeclarationSyntax)ctx.TargetNode;
        var location = LocationInfo.From(type.Locations.FirstOrDefault());
        var diagnostics = new List<DiagnosticSpec>();
        var fullName = type.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);

        if (!syntax.Modifiers.Any(m => m.Text == "partial") || type.DeclaredAccessibility != Accessibility.Public || type.IsGenericType || type.ContainingType is not null)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.NotPartialPublic.Id, $"The [Workflow] class '{type.Name}' must be partial, public, non-generic and not nested.", location));
        }

        string? input = null;
        string? output = null;
        var inputPrimitive = false;
        var outputPrimitive = false;
        for (var b = type.BaseType; b is not null; b = b.BaseType)
        {
            if (b is { IsGenericType: true } && b.OriginalDefinition.ToDisplayString() == "Cloudflare.Workers.Workflows.Workflow<TIn, TOut>")
            {
                input = TypeName(b.TypeArguments[0]);
                output = TypeName(b.TypeArguments[1]);
                inputPrimitive = DurableObjectGenerator.IsPrimitive(b.TypeArguments[0]);
                outputPrimitive = DurableObjectGenerator.IsPrimitive(b.TypeArguments[1]);
            }
        }

        if (input is null) diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [Workflow] class '{type.Name}' must derive from Workflow<TIn, TOut>.", location));

        string? explicitName = null;
        foreach (var a in ctx.Attributes)
        {
            foreach (var named in a.NamedArguments)
            {
                if (named.Key == "Name") explicitName = named.Value.Value as string;
            }
        }

        var (ctorParams, hasCtor) = ProgramGenerator.Constructor(type);
        return new WorkflowSpec(fullName, type.Name, explicitName ?? Names.Kebab(type.Name), input, output, inputPrimitive, outputPrimitive, ctorParams, hasCtor, new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()));
    }

    private static string TypeName(ITypeSymbol type) => type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);

    private static void Emit(SourceProductionContext context, ImmutableArray<WorkflowSpec> specs, ImmutableArray<string> envs)
    {
        foreach (var spec in specs.OrderBy(s => s.FullName, StringComparer.Ordinal))
        {
            foreach (var d in spec.Diagnostics) HandlerGenerator.Report(context.ReportDiagnostic, d);
        }

        var workflows = Ordered(specs);
        var simple = workflows.GroupBy(o => o.Name).FirstOrDefault(g => g.Count() > 1);
        if (simple is not null) context.ReportDiagnostic(Diagnostic.Create(Descriptors.CannotBind, null, $"Two [Workflow] classes are named '{simple.Key}'; the exported JavaScript class name is the simple name, so the names must differ."));
        if (workflows.Count == 0) return;
        var env = envs.Length == 1 ? envs[0] : null;
        var errors = new List<string>();

        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        sb.AppendLine("namespace Cloudflare.Workers.Generated;");
        sb.AppendLine();
        sb.AppendLine("internal static class WorkflowRegistration");
        sb.AppendLine("{");
        sb.AppendLine("    [global::System.Runtime.CompilerServices.ModuleInitializer]");
        sb.AppendLine("    internal static void Register() => global::Cloudflare.Workers.Internal.Entry.RegisterWorkflows(new WorkflowDispatcher());");
        sb.AppendLine("}");
        sb.AppendLine();
        sb.AppendLine("internal sealed class WorkflowDispatcher : global::Cloudflare.Workers.Workflows.IWorkflowDispatcher");
        sb.AppendLine("{");
        sb.AppendLine("    public int FindWorkflowType(string fullName) => fullName switch");
        sb.AppendLine("    {");
        for (var i = 0; i < workflows.Count; i++) sb.AppendLine($"        {HandlerGenerator.Lit(workflows[i].FullName.Replace("global::", string.Empty))} => {i},");
        sb.AppendLine("        _ => -1,");
        sb.AppendLine("    };");
        sb.AppendLine();
        sb.AppendLine("    public global::Cloudflare.Workers.Workflows.WorkflowBase CreateWorkflow(int typeId, global::Cloudflare.Workers.WorkerEnv env) => typeId switch");
        sb.AppendLine("    {");
        for (var i = 0; i < workflows.Count; i++) sb.AppendLine($"        {i} => {Construct(workflows[i], env, errors)},");
        sb.AppendLine("        _ => throw new global::System.InvalidOperationException(\"No workflow type \" + typeId + \".\"),");
        sb.AppendLine("    };");
        sb.AppendLine("}");
        foreach (var message in errors) context.ReportDiagnostic(Diagnostic.Create(Descriptors.Services, null, message));
        context.AddSource("Workflows.g.cs", sb.ToString());
    }

    private static string Construct(WorkflowSpec o, string? env, List<string> errors)
    {
        if (!o.HasConstructor)
        {
            errors.Add($"The workflow {o.Name} needs an accessible constructor.");
            return "default!";
        }

        var args = new List<string>();
        foreach (var p in o.Constructor)
        {
            if (env is not null && p.Type == env) args.Add($"({env})env");
            else if (p.LoggerArgument is not null) args.Add($"new global::Cloudflare.Workers.Logging.Logger<{p.LoggerArgument}>(null)");
            else if (p.Type == "global::Cloudflare.Workers.Logging.ILogger") args.Add($"new global::Cloudflare.Workers.Logging.Logger({HandlerGenerator.Lit(o.FullName.Replace("global::", string.Empty))}, null)");
            else if (p.Type is "global::Cloudflare.Workers.Http.IFetch" or "global::Cloudflare.Workers.Http.Fetch") args.Add("global::Cloudflare.Workers.Http.Fetch.Default");
            else if (p.Type == "global::System.TimeProvider") args.Add("global::Cloudflare.Workers.ServiceDefaults.TimeProvider");
            else
            {
                errors.Add($"Cannot resolve the constructor parameter of type {p.Type} of the workflow {o.Name}: a workflow constructor takes the Env class, ILogger<T>, IFetch and TimeProvider.");
                args.Add("default!");
            }
        }

        return $"new {o.FullName}({string.Join(", ", args)})";
    }
}
