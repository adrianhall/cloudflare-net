using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record JsonUse(string TypeName, string Method, bool Resolvable, LocationInfo? Location);

internal sealed record JsonContext(string FullName, EquatableArray<string> Types);

/// <summary>
/// JSON by source generation only (DEC-11, spec §6.10). The user declares a <c>JsonSerializerContext</c> with <c>[JsonSerializable]</c> attributes (the System.Text.Json
/// source generator that completes it cannot see this generator's output, so the context cannot be generated here: recorded deviation). This generator finds
/// every <c>request.ReadFromJsonAsync&lt;T&gt;()</c> and <c>response.WriteAsJson&lt;T&gt;(value)</c> call, checks that <c>T</c> is covered by a context of the
/// compilation, and emits those two parameterless extension methods, which look the type info up in the context. A type that no context covers, an
/// unresolvable <c>T</c>, or a reflection-based <c>JsonSerializer</c> overload is <c>CFW0006</c>.
/// </summary>
[Generator]
internal sealed class JsonContextGenerator : IIncrementalGenerator
{
    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var uses = context.SyntaxProvider
            .CreateSyntaxProvider(
                static (node, _) => node is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "ReadFromJsonAsync" or "WriteAsJson" or "SendAsync" or "SendBatchAsync" or "DoAsync" or "WaitForEventAsync" or "SendEventAsync" or "Serialize" or "Deserialize" or "SerializeToUtf8Bytes" or "DeserializeAsync" or "SerializeAsync" } },
                static (ctx, ct) => ExtractUse(ctx, ct))
            .Where(static u => u is not null)
            .Select(static (u, _) => u!)
            .Collect();
        var contexts = context.SyntaxProvider
            .CreateSyntaxProvider(
                static (node, _) => node is ClassDeclarationSyntax { BaseList: not null },
                static (ctx, ct) => ExtractContext(ctx, ct))
            .Where(static c => c is not null)
            .Select(static (c, _) => c!)
            .Collect();
        // Types that handlers return (as JSON) or consume (queue bodies) are used by generated code, so they need a context too.
        var handlerUses = context.SyntaxProvider
            .ForAttributeWithMetadataName("Cloudflare.Workers.CloudflareWorkerAttribute", static (node, _) => node is MethodDeclarationSyntax, static (ctx, _) => HandlerUses(ctx))
            .Collect()
            .Select(static (all, _) => all.SelectMany(x => x).ToImmutableArray());
        var objectUses = context.SyntaxProvider
            .ForAttributeWithMetadataName(DurableObjectGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => ObjectUses(ctx, ct))
            .Collect()
            .Select(static (all, _) => all.SelectMany(x => x).ToImmutableArray());
        var workflowUses = context.SyntaxProvider
            .ForAttributeWithMetadataName(WorkflowGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => WorkflowUses(ctx, ct))
            .Collect()
            .Select(static (all, _) => all.SelectMany(x => x).ToImmutableArray());
        handlerUses = handlerUses.Combine(objectUses).Select(static (x, _) => x.Left.AddRange(x.Right));
        handlerUses = handlerUses.Combine(workflowUses).Select(static (x, _) => x.Left.AddRange(x.Right));
        // The reflection-JsonSerializer part of CFW0006 is reported only in a Worker project (WorkerProject): a test project may use reflection-based JSON. The uncovered-type and
        // unresolvable-type errors concern the SDK's own APIs and attributes (handlers, Durable Object RPC, workflow payloads, queue bodies) and are reported wherever they are used.
        var worker = context.AnalyzerConfigOptionsProvider.Select(static (p, _) => WorkerProject.IsWorker(p.GlobalOptions));
        context.RegisterSourceOutput(uses.Combine(handlerUses).Select(static (x, _) => x.Left.AddRange(x.Right)).Combine(contexts).Combine(worker), static (spc, input) => Emit(spc, input.Left.Left, input.Left.Right, input.Right));
    }

    private static JsonUse[] ObjectUses(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        var spec = DurableObjectGenerator.Extract(ctx, ct);
        var location = LocationInfo.From(((INamedTypeSymbol)ctx.TargetSymbol).Locations.FirstOrDefault());
        var found = new List<JsonUse>();
        foreach (var m in spec.Methods)
        {
            foreach (var p in m.Params.Where(p => !p.Primitive)) found.Add(new JsonUse(p.Type, "Durable Object RPC", true, location));
            if (m.ReturnType.Length > 0 && !m.ReturnPrimitive) found.Add(new JsonUse(m.ReturnType, "Durable Object RPC", true, location));
        }

        return found.ToArray();
    }

    private static JsonUse[] WorkflowUses(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        var spec = WorkflowGenerator.Extract(ctx, ct);
        var location = LocationInfo.From(((INamedTypeSymbol)ctx.TargetSymbol).Locations.FirstOrDefault());
        var found = new List<JsonUse>();
        if (spec.InputType is not null && !spec.InputPrimitive) found.Add(new JsonUse(spec.InputType, "workflow payload", true, location));
        if (spec.OutputType is not null && !spec.OutputPrimitive) found.Add(new JsonUse(spec.OutputType, "workflow output", true, location));
        return found.ToArray();
    }

    private static JsonUse[] HandlerUses(GeneratorAttributeSyntaxContext ctx)
    {
        var method = (IMethodSymbol)ctx.TargetSymbol;
        var location = LocationInfo.From(method.Locations.FirstOrDefault());
        var found = new List<JsonUse>();
        var returns = HandlerGenerator.ClassifyReturn(method.ReturnType, out var poco);
        if (returns is ReturnKind.Poco or ReturnKind.TaskPoco or ReturnKind.ValueTaskPoco) found.Add(new JsonUse(poco, "return", true, location));
        foreach (var p in method.Parameters)
        {
            if (p.Type is INamedTypeSymbol { IsGenericType: true } named && named.OriginalDefinition.ToDisplayString() is "Cloudflare.Workers.QueueBatch<T>" or "Cloudflare.Workers.QueueMessage<T>")
            {
                found.Add(new JsonUse(named.TypeArguments[0].WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat), "queue consumer", named.TypeArguments[0].TypeKind != TypeKind.TypeParameter, location));
            }
        }

        return found.ToArray();
    }

    private static JsonUse? ExtractUse(GeneratorSyntaxContext ctx, CancellationToken ct)
    {
        var invocation = (InvocationExpressionSyntax)ctx.Node;
        var location = LocationInfo.From(invocation.GetLocation());
        var memberName = ((MemberAccessExpressionSyntax)invocation.Expression).Name;
        var info = ctx.SemanticModel.GetSymbolInfo(invocation, ct);
        if (memberName.Identifier.Text is "SendAsync" or "SendBatchAsync")
        {
            var receiver = ctx.SemanticModel.GetTypeInfo(((MemberAccessExpressionSyntax)invocation.Expression).Expression, ct).Type as INamedTypeSymbol;
            if (receiver is not { IsGenericType: true } || receiver.OriginalDefinition.ToDisplayString() != "Cloudflare.Workers.Bindings.QueueProducer<T>") return null;
            if (info.Symbol is IMethodSymbol bound && bound.Parameters.Any(p => p.Type.Name == "JsonTypeInfo")) return null;
            var arg = receiver.TypeArguments[0];
            if (arg.TypeKind == TypeKind.Error) return null;
            return new JsonUse(arg.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat), "queue producer", arg.TypeKind != TypeKind.TypeParameter, location);
        }

        if (memberName.Identifier.Text is "DoAsync" or "WaitForEventAsync" or "SendEventAsync")
        {
            if (info.Symbol is not IMethodSymbol { IsGenericMethod: true } workflowMethod) return null;
            var workflowOwner = workflowMethod.ContainingType.OriginalDefinition.ToDisplayString();
            if (workflowOwner is not ("Cloudflare.Workers.Workflows.WorkflowStep" or "Cloudflare.Workers.Workflows.WorkflowInstance<TOut>")) return null;
            var resultType = workflowMethod.TypeArguments[0];
            if (resultType.TypeKind == TypeKind.Error || DurableObjectGenerator.IsPrimitive(resultType)) return null;
            return new JsonUse(resultType.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat), "workflow step or event", resultType.TypeKind != TypeKind.TypeParameter, location);
        }

        if (memberName.Identifier.Text is "ReadFromJsonAsync" or "WriteAsJson")
        {
            if (info.Symbol is not null) return null; // bound to the library's instance method with a JsonTypeInfo
            ITypeSymbol? t = null;
            if (memberName is GenericNameSyntax { TypeArgumentList.Arguments.Count: 1 } generic) t = ctx.SemanticModel.GetTypeInfo(generic.TypeArgumentList.Arguments[0], ct).Type;
            else if (memberName.Identifier.Text == "WriteAsJson" && invocation.ArgumentList.Arguments.Count > 0) t = ctx.SemanticModel.GetTypeInfo(invocation.ArgumentList.Arguments[0].Expression, ct).ConvertedType;
            // An argument whose type did not resolve (for example a variable assigned from the not-yet-generated ReadFromJsonAsync<T>()) cannot be checked
            // here; the call still compiles against the generated extension and a type no context covers fails at run time with a clear message.
            if (t is null || t.TypeKind == TypeKind.Error) return null;
            var methodName = memberName.Identifier.Text;
            var concrete = t.TypeKind != TypeKind.TypeParameter && t.TypeKind != TypeKind.Error;
            return new JsonUse(t.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat), methodName, concrete, location);
        }

        if (info.Symbol is not IMethodSymbol method2) return null;
        var method = method2;
        var owner = method.ContainingType.ToDisplayString();

        // Reflection-based System.Text.Json overloads: the ones without JsonTypeInfo / JsonSerializerContext.
        if (owner == "System.Text.Json.JsonSerializer" && method.Name is "Serialize" or "Deserialize" or "SerializeToUtf8Bytes" or "DeserializeAsync" or "SerializeAsync")
        {
            var covered = method.Parameters.Any(p => p.Type.Name is "JsonTypeInfo" or "JsonSerializerContext");
            if (!covered) return new JsonUse(method.Name, "reflection", false, location);
        }

        return null;
    }

    private static JsonContext? ExtractContext(GeneratorSyntaxContext ctx, CancellationToken ct)
    {
        if (ctx.SemanticModel.GetDeclaredSymbol((ClassDeclarationSyntax)ctx.Node, ct) is not INamedTypeSymbol symbol) return null;
        for (var b = symbol.BaseType; b is not null; b = b.BaseType)
        {
            if (b.ToDisplayString() != "System.Text.Json.Serialization.JsonSerializerContext") continue;
            var types = symbol.GetAttributes()
                .Where(a => a.AttributeClass?.ToDisplayString() == "System.Text.Json.Serialization.JsonSerializableAttribute" && a.ConstructorArguments.Length > 0 && a.ConstructorArguments[0].Value is ITypeSymbol)
                .Select(a => ((ITypeSymbol)a.ConstructorArguments[0].Value!).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat))
                .OrderBy(t => t, StringComparer.Ordinal)
                .ToArray();
            return new JsonContext(symbol.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat), new EquatableArray<string>(types));
        }

        return null;
    }

    private static void Emit(SourceProductionContext context, ImmutableArray<JsonUse> uses, ImmutableArray<JsonContext> contexts, bool reportDiagnostics)
    {
        var owners = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var c in contexts.OrderBy(c => c.FullName, StringComparer.Ordinal))
        {
            foreach (var t in c.Types)
            {
                if (!owners.ContainsKey(t)) owners[t] = c.FullName;
            }
        }

        var used = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var use in uses.OrderBy(u => u.Location?.FilePath, StringComparer.Ordinal).ThenBy(u => u.Location?.Span.Start))
        {
            if (use.Method == "reflection")
            {
                if (reportDiagnostics) context.ReportDiagnostic(Diagnostic.Create(Descriptors.JsonType, use.Location?.ToLocation(), $"JsonSerializer.{use.TypeName} without a JsonTypeInfo or JsonSerializerContext uses reflection, which trimming and AOT do not support; pass the type info of a source-generated JsonSerializerContext (spec §6.10)."));
            }
            else if (!use.Resolvable)
            {
                context.ReportDiagnostic(Diagnostic.Create(Descriptors.JsonType, use.Location?.ToLocation(), $"The type of {use.Method} must be a concrete type known at compile time."));
            }
            else if (!owners.ContainsKey(use.TypeName))
            {
                context.ReportDiagnostic(Diagnostic.Create(Descriptors.JsonType, use.Location?.ToLocation(), $"{use.TypeName.Replace("global::", string.Empty)} is not in a JsonSerializerContext: add [JsonSerializable(typeof({use.TypeName.Replace("global::", string.Empty)}))] to a partial class deriving from JsonSerializerContext."));
            }
            else used.Add(use.TypeName);
        }

        if (owners.Count == 0 && uses.Length == 0) return;
        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        sb.AppendLine("namespace Cloudflare.Workers.Generated;");
        sb.AppendLine();
        sb.AppendLine("/// <summary>Reads and writes JSON through the source-generated contexts of this project.</summary>");
        sb.AppendLine("public static class WorkerJsonExtensions");
        sb.AppendLine("{");
        sb.AppendLine("    internal static global::System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> Info<T>()");
        sb.AppendLine("    {");
        foreach (var type in owners.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            var ctx = owners[type];
            sb.AppendLine($"        if (typeof(T) == typeof({type})) return (global::System.Text.Json.Serialization.Metadata.JsonTypeInfo<T>)((global::System.Text.Json.Serialization.Metadata.IJsonTypeInfoResolver){ctx}.Default).GetTypeInfo(typeof({type}), {ctx}.Default.Options)!;");
        }

        sb.AppendLine("        throw new global::System.InvalidOperationException(\"No JsonSerializerContext of this project covers \" + typeof(T) + \".\");");
        sb.AppendLine("    }");
        sb.AppendLine();
        sb.AppendLine("    /// <summary>Deserializes the request body with the project's source-generated JSON metadata.</summary>");
        sb.AppendLine("    public static global::System.Threading.Tasks.ValueTask<T?> ReadFromJsonAsync<T>(this global::Cloudflare.Workers.WorkerRequest request) => request.ReadFromJsonAsync(Info<T>());");
        sb.AppendLine();
        sb.AppendLine("    /// <summary>Serializes a value as the JSON body with the project's source-generated JSON metadata.</summary>");
        sb.AppendLine("    public static void WriteAsJson<T>(this global::Cloudflare.Workers.WorkerResponse response, T value, global::System.Net.HttpStatusCode? status = null) => response.WriteAsJson(value, Info<T>(), status);");
        sb.AppendLine();
        sb.AppendLine("    /// <summary>Sends a message with the project's source-generated JSON metadata.</summary>");
        sb.AppendLine("    public static global::System.Threading.Tasks.ValueTask SendAsync<T>(this global::Cloudflare.Workers.Bindings.QueueProducer<T> queue, T message, global::Cloudflare.Workers.Bindings.QueueSendOptions? options = null, global::System.Threading.CancellationToken ct = default) => queue.SendAsync(message, Info<T>(), options, ct);");
        sb.AppendLine();
        sb.AppendLine("    /// <summary>Sends a batch of messages with the project's source-generated JSON metadata.</summary>");
        sb.AppendLine("    public static global::System.Threading.Tasks.ValueTask SendBatchAsync<T>(this global::Cloudflare.Workers.Bindings.QueueProducer<T> queue, global::System.Collections.Generic.IEnumerable<T> messages, global::Cloudflare.Workers.Bindings.QueueSendOptions? options = null, global::System.Threading.CancellationToken ct = default) => queue.SendBatchAsync(messages, Info<T>(), options, ct);");
        sb.AppendLine("}");
        if (owners.Count > 0)
        {
            sb.AppendLine();
            sb.AppendLine("internal static class JsonInfoRegistration");
            sb.AppendLine("{");
            sb.AppendLine("    [global::System.Runtime.CompilerServices.ModuleInitializer]");
            sb.AppendLine("    internal static void Register() => global::Cloudflare.Workers.Workflows.JsonInfoRegistry.Register(static type =>");
            sb.AppendLine("    {");
            foreach (var type in owners.Keys.OrderBy(k => k, StringComparer.Ordinal))
            {
                var ctx = owners[type];
                sb.AppendLine($"        if (type == typeof({type})) return ((global::System.Text.Json.Serialization.Metadata.IJsonTypeInfoResolver){ctx}.Default).GetTypeInfo(type, {ctx}.Default.Options);");
            }

            sb.AppendLine("        return null;");
            sb.AppendLine("    });");
            sb.AppendLine("}");
        }

        context.AddSource("WorkerJson.g.cs", sb.ToString());
    }
}
