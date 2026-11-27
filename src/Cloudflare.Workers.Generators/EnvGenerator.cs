using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record EnvPropertySpec(string Name, string Kind, string EnvName, string? Resource, string? Default, string TypeName);

internal sealed record EnvSpec(
    string ClassName,
    string? Namespace,
    EquatableArray<EnvPropertySpec> Properties,
    EquatableArray<DiagnosticSpec> Diagnostics)
{
    public string FullName => (Namespace is null ? "global::" : "global::" + Namespace + ".") + ClassName;
}

/// <summary>
/// Completes the user's <c>[WorkerEnv] partial class Env</c> (DEC-72): the <c>: WorkerEnv</c> base, the constructor, one partial property per
/// binding (<c>[D1Database]</c>, <c>[Var]</c>, <c>[Secret]</c>), the factory registration and the C# 14 extension property <c>Env</c> on <c>WorkerContext</c>.
/// </summary>
[Generator]
internal sealed class EnvGenerator : IIncrementalGenerator
{
    internal const string AttributeName = "Cloudflare.Workers.Bindings.WorkerEnvAttribute";

    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var envs = context.SyntaxProvider
            .ForAttributeWithMetadataName(AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => Extract(ctx, ct))
            .WithTrackingName("Envs")
            .Collect();
        context.RegisterSourceOutput(envs, static (spc, list) => Emit(spc, list));
    }

    internal static EnvSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        _ = ct;
        var symbol = (INamedTypeSymbol)ctx.TargetSymbol;
        var syntax = (ClassDeclarationSyntax)ctx.TargetNode;
        var location = LocationInfo.From(symbol.Locations.FirstOrDefault());
        var diagnostics = new List<DiagnosticSpec>();

        if (!syntax.Modifiers.Any(m => m.Text == "partial") || symbol.DeclaredAccessibility != Accessibility.Public || symbol.IsGenericType || symbol.ContainingType is not null)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.NotPartialPublic.Id, $"The [WorkerEnv] class '{symbol.Name}' must be partial, public, non-generic and not nested.", location));
        }

        var properties = new List<EnvPropertySpec>();
        var seen = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var property in symbol.GetMembers().OfType<IPropertySymbol>())
        {
            foreach (var attr in property.GetAttributes())
            {
                var attrName = attr.AttributeClass?.ToDisplayString();
                string kind;
                string? resource = null;
                string? positionalName = null;
                string? defaultValue = null;
                string expectedType;
                switch (attrName)
                {
                    case "Cloudflare.Workers.Bindings.D1DatabaseAttribute":
                        kind = "d1";
                        resource = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.D1.D1Database";
                        break;
                    case "Cloudflare.Workers.Bindings.KvNamespaceAttribute":
                        kind = "kv";
                        resource = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.Bindings.KvNamespace";
                        break;
                    case "Cloudflare.Workers.Bindings.R2BucketAttribute":
                        kind = "r2";
                        resource = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.Bindings.R2Bucket";
                        break;
                    case "Cloudflare.Workers.Bindings.QueueProducerAttribute":
                        kind = "queue";
                        resource = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.Bindings.QueueProducer<T>";
                        break;
                    case "Cloudflare.Workers.Bindings.ServiceBindingAttribute":
                        kind = "service";
                        resource = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.Bindings.ServiceBinding";
                        break;
                    case "Cloudflare.Workers.DurableObjects.DurableObjectBindingAttribute":
                        kind = "do";
                        expectedType = "Cloudflare.Workers.DurableObjects.DurableObjectNamespace<T>";
                        if (property.Type is INamedTypeSymbol { IsGenericType: true } ns)
                        {
                            resource = ns.TypeArguments[0].Name;
                            if (!ns.TypeArguments[0].GetAttributes().Any(a => a.AttributeClass?.ToDisplayString() == DurableObjectGenerator.AttributeName))
                            {
                                diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"Property '{property.Name}' binds {ns.TypeArguments[0].Name}, which is not a [DurableObject] class of this project.", LocationInfo.From(property.Locations.FirstOrDefault())));
                                continue;
                            }
                        }

                        break;
                    case "Cloudflare.Workers.Workflows.WorkflowBindingAttribute":
                        kind = "wf";
                        expectedType = "Cloudflare.Workers.Workflows.WorkflowBinding<TWorkflow, TIn, TOut>";
                        if (property.Type is INamedTypeSymbol { IsGenericType: true } wb)
                        {
                            resource = wb.TypeArguments[0].Name;
                            if (!wb.TypeArguments[0].GetAttributes().Any(a => a.AttributeClass?.ToDisplayString() == WorkflowGenerator.AttributeName))
                            {
                                diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"Property '{property.Name}' binds {wb.TypeArguments[0].Name}, which is not a [Workflow] class of this project.", LocationInfo.From(property.Locations.FirstOrDefault())));
                                continue;
                            }
                        }

                        break;
                    case "Cloudflare.Workers.Bindings.VarAttribute":
                        kind = "var";
                        positionalName = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "string";
                        break;
                    case "Cloudflare.Workers.Bindings.SecretAttribute":
                        kind = "secret";
                        positionalName = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                        expectedType = "Cloudflare.Workers.Bindings.Secret";
                        break;
                    default:
                        continue;
                }

                string? nameOverride = null;
                foreach (var named in attr.NamedArguments)
                {
                    if (named.Key == "Name") nameOverride = named.Value.Value as string;
                    else if (named.Key == "Default") defaultValue = named.Value.Value as string;
                }

                var propertyLocation = LocationInfo.From(property.Locations.FirstOrDefault());
                var envName = nameOverride ?? positionalName ?? Names.UpperSnake(property.Name);
                var typeName = property.Type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
                if ((kind == "queue" || kind == "do" || kind == "wf") && property.Type is INamedTypeSymbol { IsGenericType: true } producer) typeName = producer.OriginalDefinition.ToDisplayString();
                if (typeName != expectedType)
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"Property '{property.Name}' is declared with a [{attr.AttributeClass!.Name.Replace("Attribute", "")}] attribute and must have type {expectedType}.", propertyLocation));
                    continue;
                }

                if (!property.IsPartialDefinition || property.GetMethod is null || property.SetMethod is not null)
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"Property '{property.Name}' must be a get-only partial property (public partial {expectedType} {property.Name} {{ get; }}).", propertyLocation));
                    continue;
                }

                if (!Names.IsEnvName(envName))
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"The env binding name '{envName}' of property '{property.Name}' is not a valid name (letters, digits and underscore, not starting with a digit).", propertyLocation));
                    continue;
                }

                // The CFW_ prefix belongs to the SDK: CFW_QUEUES (the deployed -> declared queue names of the Worker host) and whatever follows it.
                if (envName.StartsWith("CFW_", StringComparison.Ordinal))
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"The env binding name '{envName}' of property '{property.Name}' is reserved: names that start with CFW_ belong to the SDK (for example CFW_QUEUES); set Name = \"…\" to another name.", propertyLocation));
                    continue;
                }

                if (seen.TryGetValue(envName, out var other))
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.Env.Id, $"Properties '{other}' and '{property.Name}' resolve to the same env binding name '{envName}'; set Name = \"…\" on one of them.", propertyLocation));
                    continue;
                }

                seen[envName] = property.Name;
                properties.Add(new EnvPropertySpec(property.Name, kind, envName, resource, defaultValue, property.Type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat)));
            }
        }

        return new EnvSpec(
            symbol.Name,
            symbol.ContainingNamespace.IsGlobalNamespace ? null : symbol.ContainingNamespace.ToDisplayString(),
            new EquatableArray<EnvPropertySpec>(properties.ToArray()),
            new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()));
    }

    private static void Emit(SourceProductionContext context, ImmutableArray<EnvSpec> envs)
    {
        if (envs.Length == 0) return;
        if (envs.Length > 1)
        {
            foreach (var extra in envs.Skip(1)) context.ReportDiagnostic(Diagnostic.Create(Descriptors.Env, null, $"[WorkerEnv] is declared more than once ({string.Join(", ", envs.Select(e => e.ClassName))}); a project has exactly one Env."));
        }

        var env = envs[0];
        var failed = false;
        foreach (var d in env.Diagnostics)
        {
            HandlerGenerator.Report(context.ReportDiagnostic, d);
            failed = true;
        }

        if (failed || envs.Length > 1) return;
        context.AddSource("Env.g.cs", Render(env));
    }

    internal static string Render(EnvSpec env)
    {
        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        if (env.Namespace is not null) sb.AppendLine($"namespace {env.Namespace}").AppendLine("{");
        sb.AppendLine($"partial class {env.ClassName} : global::Cloudflare.Workers.WorkerEnv");
        sb.AppendLine("{");
        sb.AppendLine($"    public {env.ClassName}(int handle) : base(handle) {{ }}");
        foreach (var p in env.Properties)
        {
            sb.AppendLine();
            switch (p.Kind)
            {
                case "d1":
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => new global::Cloudflare.Workers.D1.D1Database(Handle, {HandlerGenerator.Lit(p.EnvName)}); }}");
                    break;
                case "kv":
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => new global::Cloudflare.Workers.Bindings.KvNamespace(Handle, {HandlerGenerator.Lit(p.EnvName)}); }}");
                    break;
                case "r2":
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => new global::Cloudflare.Workers.Bindings.R2Bucket(Handle, {HandlerGenerator.Lit(p.EnvName)}); }}");
                    break;
                case "queue":
                case "do":
                case "wf":
                case "service":
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => new {p.TypeName}(Handle, {HandlerGenerator.Lit(p.EnvName)}); }}");
                    break;
                case "var":
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => GetVar({HandlerGenerator.Lit(p.EnvName)}, {(p.Default is null ? "null" : HandlerGenerator.Lit(p.Default))}); }}");
                    break;
                default:
                    sb.AppendLine($"    public partial {p.TypeName} {p.Name} {{ get => GetSecret({HandlerGenerator.Lit(p.EnvName)}); }}");
                    break;
            }
        }

        sb.AppendLine("}");
        if (env.Namespace is not null) sb.AppendLine("}");
        sb.AppendLine();
        sb.AppendLine("namespace Cloudflare.Workers.Generated");
        sb.AppendLine("{");
        sb.AppendLine("    internal static class EnvRegistration");
        sb.AppendLine("    {");
        sb.AppendLine("        [global::System.Runtime.CompilerServices.ModuleInitializer]");
        sb.AppendLine($"        internal static void Register() => global::Cloudflare.Workers.Internal.Entry.RegisterEnv(handle => new {env.FullName}(handle));");
        sb.AppendLine("    }");
        sb.AppendLine();
        sb.AppendLine("    /// <summary>Gives <c>ctx.Env</c> the user's Env type (DEC-72).</summary>");
        sb.AppendLine("    public static class WorkerContextEnvExtensions");
        sb.AppendLine("    {");
        sb.AppendLine("        extension(global::Cloudflare.Workers.WorkerContext context)");
        sb.AppendLine("        {");
        sb.AppendLine($"            public {env.FullName} Env => ({env.FullName})context.EnvBase;");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        sb.AppendLine("}");
        return sb.ToString();
    }
}
