using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

/// <summary>Discovers <c>[CloudflareWorker]</c> HTTP handlers and generates the router, dispatcher, module initializer and manifest.</summary>
[Generator]
internal sealed class HandlerGenerator : IIncrementalGenerator
{
    internal static class TrackingNames
    {
        public const string Handlers = "Handlers";
    }

    private const string WorkerAttribute = "Cloudflare.Workers.CloudflareWorkerAttribute";

    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var handlers = context.SyntaxProvider
            .ForAttributeWithMetadataName(
                WorkerAttribute,
                static (node, _) => node is MethodDeclarationSyntax,
                static (ctx, ct) => Extract(ctx, ct))
            .WithTrackingName(TrackingNames.Handlers)
            .Collect();

        var inputs = handlers.Combine(MiddlewareProvider(context));
        context.RegisterSourceOutput(inputs, static (spc, input) => Emit(spc, input.Left, input.Right));
    }

    /// <summary>The <c>UseMiddleware&lt;T&gt;</c>/<c>UseWhen&lt;T&gt;</c> calls of the project, in source order (the pipeline order).</summary>
    internal static IncrementalValueProvider<ImmutableArray<MiddlewareSpec>> MiddlewareProvider(IncrementalGeneratorInitializationContext context) =>
        context.SyntaxProvider
            .CreateSyntaxProvider(
                static (node, _) => node is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name: GenericNameSyntax g } } && g.Identifier.Text is "UseMiddleware" or "UseWhen",
                static (ctx, ct) => ExtractMiddleware(ctx, ct))
            .Where(static m => m is not null)
            .Select(static (m, _) => m!)
            .Collect()
            .Select(static (all, _) => all.OrderBy(m => m.File, StringComparer.Ordinal).ThenBy(m => m.Position).ToImmutableArray());

    private static MiddlewareSpec? ExtractMiddleware(GeneratorSyntaxContext ctx, CancellationToken ct)
    {
        var invocation = (InvocationExpressionSyntax)ctx.Node;
        if (ctx.SemanticModel.GetSymbolInfo(invocation, ct).Symbol is not IMethodSymbol method || method.ContainingType.ToDisplayString() != "Cloudflare.Workers.WorkerApplicationBuilder") return null;
        var type = method.TypeArguments[0].WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
        var conditional = false;
        for (var n = invocation.Parent; n is not null; n = n.Parent)
        {
            if (n is IfStatementSyntax or ElseClauseSyntax or SwitchStatementSyntax or SwitchSectionSyntax or ForStatementSyntax or ForEachStatementSyntax or WhileStatementSyntax or DoStatementSyntax or TryStatementSyntax or ConditionalExpressionSyntax or LambdaExpressionSyntax or LocalFunctionStatementSyntax) conditional = true;
        }

        var (parameters, hasCtor) = ProgramGenerator.Constructor(method.TypeArguments[0]);
        return new MiddlewareSpec(type, invocation.SyntaxTree.FilePath, invocation.SpanStart, conditional, LocationInfo.From(invocation.GetLocation()), parameters, hasCtor, method.TypeArguments[0].IsAbstract);
    }

    // ---------------------------------------------------------------- extraction

    internal static HandlerSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        var method = (IMethodSymbol)ctx.TargetSymbol;
        var location = LocationInfo.From(method.Locations.FirstOrDefault());
        var diagnostics = new List<DiagnosticSpec>();
        var name = method.Name;
        foreach (var attr in ctx.Attributes)
        {
            if (attr.ConstructorArguments.Length > 0 && attr.ConstructorArguments[0].Value is string n) name = n;
        }

        // Triggers: parameters carrying [HttpRoute] / [CronTrigger] / [QueueConsumer].
        var routes = new List<RouteSpec>();
        var triggerCount = 0;
        string? cronSchedule = null;
        QueueSpec? queueSpec = null;
        var nonHttp = false;
        foreach (var parameter in method.Parameters)
        {
            foreach (var attr in parameter.GetAttributes())
            {
                var attrName = attr.AttributeClass?.Name;
                if (attrName == "HttpRouteAttribute")
                {
                    triggerCount++;
                    var httpMethod = (attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null) ?? "GET";
                    var template = (attr.ConstructorArguments.Length > 1 ? attr.ConstructorArguments[1].Value as string : null) ?? string.Empty;
                    if (RouteTemplate.TryParse(template, out var segments, out var error))
                    {
                        routes.Add(new RouteSpec(httpMethod.ToUpperInvariant(), template, new EquatableArray<SegmentSpec>(segments)));
                    }
                    else
                    {
                        diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Invalid route template '{template}' on handler '{name}': {error}.", LocationInfo.From(attr.ApplicationSyntaxReference?.GetSyntax(ct).GetLocation())));
                    }
                }
                else if (attrName == "CronTriggerAttribute")
                {
                    triggerCount++;
                    nonHttp = true;
                    cronSchedule = attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null;
                    var problem = CronValidator.Validate(cronSchedule);
                    if (problem is not null)
                    {
                        // The diagnostic points at the string literal; a mistake with an exact 5-field equivalent carries it for the code fix (Cloudflare.Workers.CodeFixes).
                        var literal = (attr.ApplicationSyntaxReference?.GetSyntax(ct) as AttributeSyntax)?.ArgumentList?.Arguments.FirstOrDefault()?.Expression;
                        var suggestion = CronValidator.Suggest(cronSchedule);
                        diagnostics.Add(new DiagnosticSpec(Descriptors.Cron.Id, problem, LocationInfo.From((literal ?? attr.ApplicationSyntaxReference?.GetSyntax(ct))?.GetLocation()), suggestion?.Fixed, suggestion?.Title));
                    }
                }
                else if (attrName == "QueueConsumerAttribute")
                {
                    triggerCount++;
                    nonHttp = true;
                    queueSpec = ReadQueue(attr, name, diagnostics, LocationInfo.From(attr.ApplicationSyntaxReference?.GetSyntax(ct).GetLocation()));
                }
            }
        }

        var parameterCountWithTrigger = method.Parameters.Count(p => p.GetAttributes().Any(a => a.AttributeClass?.Name is "HttpRouteAttribute" or "CronTriggerAttribute" or "QueueConsumerAttribute"));
        if (parameterCountWithTrigger != 1)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.MissingTrigger.Id, $"{name}|{parameterCountWithTrigger}", location));
        }

        // Return type.
        var returnKind = ClassifyReturn(method.ReturnType, out var pocoType);
        if (nonHttp && returnKind is not (ReturnKind.Void or ReturnKind.Task or ReturnKind.ValueTask))
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Handler '{name}' is a cron or queue handler and must return void, Task or ValueTask.", location));
        }
        else if (returnKind == ReturnKind.Invalid)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Handler '{name}' must return void, WorkerResponse, Task, Task<WorkerResponse>, ValueTask, ValueTask<WorkerResponse> or a type serialisable as JSON (or a Task/ValueTask of one).", location));
        }

        var type = method.ContainingType;

        // Parameters.
        var parameters = new List<ParameterSpec>();
        foreach (var parameter in method.Parameters)
        {
            var display = parameter.Type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
            var isTrigger = parameter.GetAttributes().Any(a => a.AttributeClass?.Name is "HttpRouteAttribute" or "CronTriggerAttribute" or "QueueConsumerAttribute");
            var nullable = parameter.Type.NullableAnnotation == NullableAnnotation.Annotated || parameter.Type.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T;
            if (isTrigger)
            {
                var triggerName = parameter.GetAttributes().First(a => a.AttributeClass?.Name is "HttpRouteAttribute" or "CronTriggerAttribute" or "QueueConsumerAttribute").AttributeClass!.Name;
                if (triggerName == "CronTriggerAttribute")
                {
                    if (display != "Cloudflare.Workers.CronContext") diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [CronTrigger] parameter '{parameter.Name}' of handler '{name}' must be a CronContext.", location));
                    parameters.Add(new ParameterSpec(ParameterKind.Cron, parameter.Name, "cron", false));
                }
                else if (triggerName == "QueueConsumerAttribute")
                {
                    var queueType = (parameter.Type as INamedTypeSymbol)?.OriginalDefinition.ToDisplayString();
                    if (queueType is "Cloudflare.Workers.QueueBatch<T>" or "Cloudflare.Workers.QueueMessage<T>")
                    {
                        var body = ((INamedTypeSymbol)parameter.Type).TypeArguments[0].WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
                        parameters.Add(new ParameterSpec(queueType.EndsWith("QueueBatch<T>", StringComparison.Ordinal) ? ParameterKind.QueueBatch : ParameterKind.QueueMessage, parameter.Name, body, false));
                    }
                    else
                    {
                        diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [QueueConsumer] parameter '{parameter.Name}' of handler '{name}' must be a QueueBatch<T> or a QueueMessage<T>.", location));
                        parameters.Add(new ParameterSpec(ParameterKind.QueueBatch, parameter.Name, "object", false));
                    }
                }
                else
                {
                    if (display != "Cloudflare.Workers.WorkerRequest") diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [HttpRoute] parameter '{parameter.Name}' of handler '{name}' must be a WorkerRequest.", location));
                    parameters.Add(new ParameterSpec(ParameterKind.Request, parameter.Name, "request", false));
                }
            }
            else if (display == "Cloudflare.Workers.WorkerContext") parameters.Add(new ParameterSpec(ParameterKind.Context, parameter.Name, "context", false));
            else if (display == "System.Threading.CancellationToken") parameters.Add(new ParameterSpec(ParameterKind.Cancellation, parameter.Name, "token", false));
            else
            {
                var inner = parameter.Type is INamedTypeSymbol { OriginalDefinition.SpecialType: SpecialType.System_Nullable_T } nt ? nt.TypeArguments[0].ToDisplayString() : display;
                parameters.Add(new ParameterSpec(ParameterKind.RouteValue, parameter.Name, inner switch
                {
                    "string" => "string",
                    "int" => "int",
                    "long" => "long",
                    "bool" => "bool",
                    "System.Guid" => "guid",
                    _ => "other:" + inner,
                }, nullable));
            }
        }

        if (nonHttp)
        {
            foreach (var p in parameters.Where(p => p.Kind == ParameterKind.RouteValue))
            {
                diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Parameter '{p.Name}' of handler '{name}' cannot be bound: cron and queue handlers take only their trigger parameter, WorkerContext and CancellationToken.", location));
            }
        }

        // Each route must be able to bind every route-value parameter.
        foreach (var route in routes)
        {
            foreach (var p in parameters.Where(p => p.Kind == ParameterKind.RouteValue))
            {
                var segment = route.Segments.FirstOrDefault(s => s.Kind != SegmentKind.Literal && string.Equals(s.Text, p.Name, StringComparison.OrdinalIgnoreCase));
                if (segment is null)
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Parameter '{p.Name}' of handler '{name}' has no matching {{{p.Name}}} in route '{route.Template}'.", location));
                    continue;
                }

                var expected = segment.Kind == SegmentKind.CatchAll ? "string" : segment.TypeConstraint switch { "int" => "int", "long" => "long", "guid" => "guid", "bool" => "bool", _ => "string" };
                if (p.TypeKey != expected && p.TypeKey != "string")
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Parameter '{p.Name}' of handler '{name}' is not compatible with route parameter '{{{segment.Text}}}' of '{route.Template}' (expected {expected}).", location));
                }
                else if (segment.Optional && !p.IsNullable)
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Parameter '{p.Name}' of handler '{name}' must be nullable because '{{{segment.Text}?}}' is optional in route '{route.Template}'.", location));
                }
            }
        }

        var typeName = type.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
        return new HandlerSpec(
            typeName,
            method.Name,
            name,
            method.IsStatic,
            returnKind,
            new EquatableArray<RouteSpec>(routes.ToArray()),
            new EquatableArray<ParameterSpec>(parameters.ToArray()),
            new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()),
            cronSchedule,
            queueSpec,
            pocoType);
    }

    private static QueueSpec ReadQueue(AttributeData attr, string handler, List<DiagnosticSpec> diagnostics, LocationInfo? location)
    {
        var queue = (attr.ConstructorArguments.Length > 0 ? attr.ConstructorArguments[0].Value as string : null) ?? string.Empty;
        int batch = 10, timeout = 5, retries = 3;
        string? dlq = null;
        foreach (var named in attr.NamedArguments)
        {
            switch (named.Key)
            {
                case "MaxBatchSize": batch = (int)(named.Value.Value ?? 10); break;
                case "MaxBatchTimeoutSeconds": timeout = (int)(named.Value.Value ?? 5); break;
                case "MaxRetries": retries = (int)(named.Value.Value ?? 3); break;
                case "DeadLetterQueue": dlq = named.Value.Value as string; break;
            }
        }

        void Bad(string text) => diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"[QueueConsumer] of handler '{handler}': {text}.", location));
        if (!System.Text.RegularExpressions.Regex.IsMatch(queue, "^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$")) Bad($"the queue name '{queue}' must be 1 to 63 letters, digits, '-' or '_' and start with a letter or digit");
        if (batch is < 1 or > 100) Bad($"MaxBatchSize {batch} must be 1 to 100");
        if (timeout is < 0 or > 60) Bad($"MaxBatchTimeoutSeconds {timeout} must be 0 to 60");
        if (retries is < 0 or > 100) Bad($"MaxRetries {retries} must be 0 to 100");
        if (dlq is not null && (dlq.Length == 0 || dlq == queue)) Bad("DeadLetterQueue must name a different, non-empty queue");
        return new QueueSpec(queue, batch, timeout, retries, dlq);
    }

    internal static ReturnKind ClassifyReturn(ITypeSymbol type, out string pocoType)
    {
        pocoType = string.Empty;
        var display = type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
        switch (display)
        {
            case "void": return ReturnKind.Void;
            case "Cloudflare.Workers.WorkerResponse": return ReturnKind.Response;
            case "System.Threading.Tasks.Task": return ReturnKind.Task;
            case "System.Threading.Tasks.Task<Cloudflare.Workers.WorkerResponse>": return ReturnKind.TaskResponse;
            case "System.Threading.Tasks.Task<Cloudflare.Workers.WorkerResponse?>": return ReturnKind.TaskResponse;
            case "System.Threading.Tasks.ValueTask": return ReturnKind.ValueTask;
            case "System.Threading.Tasks.ValueTask<Cloudflare.Workers.WorkerResponse>": return ReturnKind.ValueTaskResponse;
            default:
                if (type is INamedTypeSymbol { IsGenericType: true } named && named.OriginalDefinition.ToDisplayString() is "System.Threading.Tasks.Task<TResult>" or "System.Threading.Tasks.ValueTask<TResult>")
                {
                    if (((INamedTypeSymbol)type).TypeArguments[0].TypeKind is not (TypeKind.Class or TypeKind.Struct or TypeKind.Interface or TypeKind.Array)) return ReturnKind.Invalid;
                    pocoType = ((INamedTypeSymbol)type).TypeArguments[0].WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
                    return type.OriginalDefinition.ToDisplayString() == "System.Threading.Tasks.Task<TResult>" ? ReturnKind.TaskPoco : ReturnKind.ValueTaskPoco;
                }

                if (type.TypeKind is TypeKind.Class or TypeKind.Struct or TypeKind.Interface or TypeKind.Array && type.SpecialType != SpecialType.System_Void)
                {
                    pocoType = type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
                    return ReturnKind.Poco;
                }

                return ReturnKind.Invalid;
        }
    }

    // ---------------------------------------------------------------- emission

    internal sealed record RouteEntry(HandlerSpec Handler, RouteSpec Route, SegmentSpec[] Segments);

    private static void Emit(SourceProductionContext context, ImmutableArray<HandlerSpec> handlers, ImmutableArray<MiddlewareSpec> middlewareCalls)
    {
        var entries = BuildEntries(handlers, context.ReportDiagnostic);
        var (scheduled, queues) = BuildTriggers(handlers, context.ReportDiagnostic);
        var middleware = Middleware(middlewareCalls, context.ReportDiagnostic);
        if (entries.Count + scheduled.Count + queues.Count > 0) context.AddSource("CloudflareDispatcher.g.cs", EmitDispatcher(entries, scheduled, queues, middleware));
    }

    /// <summary>The middleware types in pipeline order. Conditional calls and duplicates are CFW0010 (reported once, by the dispatcher generator only).</summary>
    internal static List<string> Middleware(ImmutableArray<MiddlewareSpec> calls, Action<Diagnostic>? report)
    {
        var types = new List<string>();
        foreach (var call in calls)
        {
            if (call.Conditional)
            {
                report?.Invoke(Diagnostic.Create(Descriptors.Services, call.Location?.ToLocation(), $"The middleware registration of {call.Type.Replace("global::", string.Empty)} is conditional or in a loop/lambda and cannot be analysed at compile time; register it unconditionally (use UseWhen<T>(predicate) for a runtime condition)."));
                continue;
            }

            if (types.Contains(call.Type))
            {
                report?.Invoke(Diagnostic.Create(Descriptors.Services, call.Location?.ToLocation(), $"The middleware {call.Type.Replace("global::", string.Empty)} is registered more than once."));
                continue;
            }

            types.Add(call.Type);
        }

        return types;
    }

    /// <summary>Orders the cron and queue handlers (the indexes the manifest and the host use) and drops handlers with errors and second consumers of a queue.</summary>
    internal static (List<HandlerSpec> Scheduled, List<HandlerSpec> Queues) BuildTriggers(ImmutableArray<HandlerSpec> handlers, Action<Diagnostic>? report)
    {
        var ordered = handlers.Where(h => !h.HasErrors).OrderBy(h => h.TypeName, StringComparer.Ordinal).ThenBy(h => h.MethodName, StringComparer.Ordinal).ToList();
        var scheduled = ordered.Where(h => h.CronSchedule is not null).ToList();
        var queues = new List<HandlerSpec>();
        var seen = new Dictionary<string, HandlerSpec>(StringComparer.Ordinal);
        foreach (var h in ordered.Where(h => h.Queue is not null))
        {
            if (seen.TryGetValue(h.Queue!.Queue, out var first))
            {
                report?.Invoke(Diagnostic.Create(Descriptors.CannotBind, null, $"Handlers '{first.HandlerName}' and '{h.HandlerName}' both consume queue '{h.Queue.Queue}'; a queue has one consumer."));
                continue;
            }

            seen[h.Queue.Queue] = h;
            queues.Add(h);
        }

        return (scheduled, queues);
    }

    /// <summary>
    /// Orders handlers by metadata name, drops those with errors and routes that conflict (CFW0012) and sorts the rest by specificity. The same list
    /// feeds the dispatcher and the manifest; only the dispatcher generator passes a diagnostic sink, so each diagnostic is reported once.
    /// </summary>
    internal static List<RouteEntry> BuildEntries(ImmutableArray<HandlerSpec> handlers, Action<Diagnostic>? report)
    {
        // Stable order: type, method (metadata names), then the attribute order inside a handler.
        var ordered = handlers.OrderBy(h => h.TypeName, StringComparer.Ordinal).ThenBy(h => h.MethodName, StringComparer.Ordinal).ToList();
        if (report is not null)
        {
            foreach (var handler in ordered)
            {
                foreach (var d in handler.Diagnostics) Report(report, d);
            }
        }

        var entries = new List<RouteEntry>();
        foreach (var h in ordered.Where(h => !h.HasErrors))
        {
            foreach (var r in h.Routes) entries.Add(new RouteEntry(h, r, r.Segments.ToArray()));
        }

        // CFW0012: same method and a shared precedence signature.
        var seen = new Dictionary<string, RouteEntry>(StringComparer.Ordinal);
        var conflicted = new HashSet<RouteEntry>();
        foreach (var entry in entries)
        {
            foreach (var signature in RouteTemplate.Signatures(entry.Segments))
            {
                var key = entry.Route.Method + " " + signature;
                if (seen.TryGetValue(key, out var other) && !ReferenceEquals(other, entry))
                {
                    conflicted.Add(entry);
                    report?.Invoke(Diagnostic.Create(Descriptors.AmbiguousRoute, null, entry.Route.Method + " " + entry.Route.Template, other.Route.Method + " " + other.Route.Template + " (" + other.Handler.HandlerName + ")"));
                    break;
                }

                seen[key] = entry;
            }
        }

        entries = entries.Where(e => !conflicted.Contains(e)).ToList();
        entries.Sort(CompareEntries);
        return entries;
    }

    internal static void Report(Action<Diagnostic> report, DiagnosticSpec d)
    {
        var location = d.Location?.ToLocation();
        if (d.Id == Descriptors.MissingTrigger.Id)
        {
            var parts = d.Argument.Split('|');
            report(Diagnostic.Create(Descriptors.MissingTrigger, location, parts[0], parts[1]));
        }
        else if (d.Id == Descriptors.DoRpc.Id) report(Diagnostic.Create(Descriptors.DoRpc, location, d.Argument));
        else if (d.Id == Descriptors.Cron.Id)
        {
            var properties = d.FixedValue is null ? ImmutableDictionary<string, string?>.Empty : ImmutableDictionary<string, string?>.Empty.Add("fix", d.FixedValue).Add("title", d.FixTitle);
            report(Diagnostic.Create(Descriptors.Cron, location, properties, d.Argument));
        }
        else if (d.Id == Descriptors.Env.Id) report(Diagnostic.Create(Descriptors.Env, location, d.Argument));
        else if (d.Id == Descriptors.NotPartialPublic.Id) report(Diagnostic.Create(Descriptors.NotPartialPublic, location, d.Argument));
        else if (d.Id == Descriptors.Services.Id) report(Diagnostic.Create(Descriptors.Services, location, d.Argument));
        else if (d.Id == Descriptors.JsonType.Id) report(Diagnostic.Create(Descriptors.JsonType, location, d.Argument));
        else if (d.Id == Descriptors.DecimalColumn.Id) report(Diagnostic.Create(Descriptors.DecimalColumn, location, d.Argument));
        else report(Diagnostic.Create(Descriptors.CannotBind, location, d.Argument));
    }

    internal static int CompareEntries(RouteEntry a, RouteEntry b)
    {
        var ka = RouteTemplate.Specificity(a.Segments);
        var kb = RouteTemplate.Specificity(b.Segments);
        for (var i = 0; i < Math.Min(ka.Length, kb.Length); i++)
        {
            if (ka[i] != kb[i]) return ka[i].CompareTo(kb[i]);
        }

        if (ka.Length != kb.Length) return kb.Length.CompareTo(ka.Length);
        var byTemplate = string.CompareOrdinal(a.Route.Template, b.Route.Template);
        if (byTemplate != 0) return byTemplate;
        var byMethod = string.CompareOrdinal(a.Route.Method, b.Route.Method);
        return byMethod != 0 ? byMethod : string.CompareOrdinal(a.Handler.TypeName + "." + a.Handler.MethodName, b.Handler.TypeName + "." + b.Handler.MethodName);
    }

    internal static string Lit(string value) => "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";

    private static string EmitDispatcher(List<RouteEntry> entries, List<HandlerSpec> scheduled, List<HandlerSpec> queues, List<string> middleware)
    {
        var forceAsync = middleware.Count > 0;
        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        sb.AppendLine("namespace Cloudflare.Workers.Generated;");
        sb.AppendLine();
        sb.AppendLine("internal static class CloudflareModuleInitializer");
        sb.AppendLine("{");
        sb.AppendLine("    [global::System.Runtime.CompilerServices.ModuleInitializer]");
        sb.AppendLine("    internal static void Register() => global::Cloudflare.Workers.Internal.Entry.Register(new CloudflareDispatcher());");
        sb.AppendLine("}");
        sb.AppendLine();
        sb.AppendLine("internal sealed class CloudflareDispatcher : global::Cloudflare.Workers.Internal.IDispatcher");
        sb.AppendLine("{");

        // Route
        sb.AppendLine("    public int Route(string method, string path)");
        sb.AppendLine("    {");
        sb.AppendLine("        var span = global::System.MemoryExtensions.AsSpan(path);");
        sb.AppendLine("        var pathMatched = false;");
        for (var i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            var code = (i << 1) | (IsAsync(e.Handler, forceAsync) ? 1 : 0);
            sb.AppendLine($"        if (Match_{i}(span))");
            sb.AppendLine("        {");
            sb.AppendLine($"            if (string.Equals(method, {Lit(e.Route.Method)}, global::System.StringComparison.OrdinalIgnoreCase)) return {code};");
            sb.AppendLine("            pathMatched = true;");
            sb.AppendLine("        }");
        }

        sb.AppendLine("        return pathMatched ? global::Cloudflare.Workers.Internal.Entry.RouteMethodNotAllowed : global::Cloudflare.Workers.Internal.Entry.RouteNotFound;");
        sb.AppendLine("    }");
        sb.AppendLine();

        // Invoke (sync)
        sb.AppendLine("    public global::Cloudflare.Workers.WorkerResponse Invoke(int route, global::Cloudflare.Workers.WorkerContext context)");
        sb.AppendLine("    {");
        sb.AppendLine("        switch (route)");
        sb.AppendLine("        {");
        sb.AppendLine("            case global::Cloudflare.Workers.Internal.Entry.RouteNotFound:");
        sb.AppendLine("                return global::Cloudflare.Workers.Internal.Problem.Create(context.Request!, global::System.Net.HttpStatusCode.NotFound);");
        sb.AppendLine("            case global::Cloudflare.Workers.Internal.Entry.RouteMethodNotAllowed:");
        sb.AppendLine("                return global::Cloudflare.Workers.Internal.Problem.MethodNotAllowed(context.Request!, AllowFor(global::System.MemoryExtensions.AsSpan(context.Request!.Path)));");
        sb.AppendLine("        }");
        sb.AppendLine("        switch (route >> 1)");
        sb.AppendLine("        {");
        for (var i = 0; i < entries.Count; i++)
        {
            if (!IsAsync(entries[i].Handler, forceAsync)) sb.AppendLine($"            case {i}: return Invoke_{i}(context);");
        }

        sb.AppendLine("            default: throw new global::System.InvalidOperationException(\"Route \" + route + \" is not a synchronous handler.\");");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        sb.AppendLine();

        // InvokeAsync
        sb.AppendLine("    public global::System.Threading.Tasks.Task<global::Cloudflare.Workers.WorkerResponse> InvokeAsync(int route, global::Cloudflare.Workers.WorkerContext context)");
        sb.AppendLine("    {");
        sb.AppendLine("        switch (route >> 1)");
        sb.AppendLine("        {");
        for (var i = 0; i < entries.Count; i++)
        {
            if (IsAsync(entries[i].Handler, forceAsync)) sb.AppendLine($"            case {i}: return InvokeAsync_{i}(context);");
        }

        sb.AppendLine("            default: throw new global::System.InvalidOperationException(\"Route \" + route + \" is not an asynchronous handler.\");");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        sb.AppendLine();

        // Allow header
        sb.AppendLine("    private static string AllowFor(global::System.ReadOnlySpan<char> path)");
        sb.AppendLine("    {");
        sb.AppendLine("        var allow = new global::System.Collections.Generic.List<string>();");
        for (var i = 0; i < entries.Count; i++)
        {
            var m = Lit(entries[i].Route.Method);
            sb.AppendLine($"        if (Match_{i}(path) && !allow.Contains({m})) allow.Add({m});");
        }

        sb.AppendLine("        allow.Sort(global::System.StringComparer.Ordinal);");
        sb.AppendLine("        return string.Join(\", \", allow);");
        sb.AppendLine("    }");

        EmitTriggerSwitches(sb, scheduled, queues, forceAsync);
        sb.AppendLine();
        sb.AppendLine("    public int[] FindScheduled(string cron)");
        sb.AppendLine("    {");
        sb.AppendLine("        var found = new global::System.Collections.Generic.List<int>();");
        for (var i = 0; i < scheduled.Count; i++) sb.AppendLine($"        if (cron == {Lit(scheduled[i].CronSchedule!)}) found.Add({(i << 1) | (IsAsync(scheduled[i], forceAsync) ? 1 : 0)});");
        sb.AppendLine("        return found.ToArray();");
        sb.AppendLine("    }");
        sb.AppendLine();
        sb.AppendLine("    public int FindQueue(string queue)");
        sb.AppendLine("    {");
        for (var i = 0; i < queues.Count; i++) sb.AppendLine($"        if (queue == {Lit(queues[i].Queue!.Queue)}) return {(i << 1) | (IsAsync(queues[i], forceAsync) ? 1 : 0)};");
        sb.AppendLine("        return -1;");
        sb.AppendLine("    }");
        for (var i = 0; i < entries.Count; i++)
        {
            sb.AppendLine();
            EmitMatch(sb, i, entries[i], bind: false);
            sb.AppendLine();
            EmitMatch(sb, i, entries[i], bind: true);
            sb.AppendLine();
            EmitInvoke(sb, i, entries[i], forceAsync, middleware);
        }

        for (var i = 0; i < scheduled.Count; i++)
        {
            sb.AppendLine();
            EmitScheduled(sb, i, scheduled[i], forceAsync, middleware);
        }

        for (var i = 0; i < queues.Count; i++)
        {
            sb.AppendLine();
            EmitQueue(sb, i, queues[i], forceAsync, middleware);
        }

        sb.AppendLine("}");
        return sb.ToString();
    }

    internal static bool IsAsync(HandlerSpec handler, bool forceAsync) => handler.IsAsync || forceAsync;

    private static void EmitTriggerSwitches(StringBuilder sb, List<HandlerSpec> scheduled, List<HandlerSpec> queues, bool forceAsync)
    {
        void Switch(string signature, string method, List<HandlerSpec> list, bool async, bool returns, string args)
        {
            sb.AppendLine();
            sb.AppendLine($"    public {signature}");
            sb.AppendLine("    {");
            sb.AppendLine("        switch (index)");
            sb.AppendLine("        {");
            for (var i = 0; i < list.Count; i++)
            {
                if (IsAsync(list[i], forceAsync) == async) sb.AppendLine(returns ? $"            case {i}: return {method}_{i}({args});" : $"            case {i}: {method}_{i}({args}); return;");
            }

            sb.AppendLine($"            default: throw new global::System.InvalidOperationException(\"Handler index \" + index + \" is not {(async ? "an asynchronous" : "a synchronous")} {(method.Contains("Scheduled") ? "cron" : "queue")} handler.\");");
            sb.AppendLine("        }");
            sb.AppendLine("    }");
        }

        Switch("void InvokeScheduled(int index, global::Cloudflare.Workers.WorkerContext context, global::Cloudflare.Workers.CronContext cron)", "InvokeScheduled", scheduled, false, false, "context, cron");
        Switch("global::System.Threading.Tasks.Task InvokeScheduledAsync(int index, global::Cloudflare.Workers.WorkerContext context, global::Cloudflare.Workers.CronContext cron)", "InvokeScheduledAsync", scheduled, true, true, "context, cron");
        Switch("byte[] InvokeQueue(int index, global::Cloudflare.Workers.WorkerContext context, byte[] batchFrame)", "InvokeQueue", queues, false, true, "context, batchFrame");
        Switch("global::System.Threading.Tasks.Task<byte[]> InvokeQueueAsync(int index, global::Cloudflare.Workers.WorkerContext context, byte[] batchFrame)", "InvokeQueueAsync", queues, true, true, "context, batchFrame");
    }

    private static void EmitChain(StringBuilder sb, List<string> middleware)
    {
        for (var k = middleware.Count - 1; k >= 0; k--)
        {
            sb.AppendLine($"        var next{k} = pipeline;");
            sb.AppendLine($"        pipeline = ctx => (global::Cloudflare.Workers.MiddlewarePredicate<{middleware[k]}>.Predicate?.Invoke(ctx) ?? true) ? {ServiceFactoryName(middleware[k])}(ctx).InvokeAsync(ctx, next{k}) : next{k}(ctx);");
        }
    }

    private static string HandlerTarget(HandlerSpec h, string c, StringBuilder sb, string indent)
    {
        if (h.IsStatic) return h.TypeName;
        sb.AppendLine($"{indent}var handler = {ServiceFactoryName(h.TypeName)}({c});");
        return "handler";
    }

    private static string Call(HandlerSpec h, string target, string c, string? messageVariable)
    {
        var args = new List<string>();
        foreach (var p in h.Parameters)
        {
            switch (p.Kind)
            {
                case ParameterKind.Cron: args.Add("cron"); break;
                case ParameterKind.QueueBatch: args.Add("batch"); break;
                case ParameterKind.QueueMessage: args.Add(messageVariable ?? "message"); break;
                case ParameterKind.Context: args.Add(c); break;
                case ParameterKind.Cancellation: args.Add(c + ".CancellationToken"); break;
            }
        }

        return $"{target}.{h.MethodName}({string.Join(", ", args)})";
    }

    private static void EmitScheduled(StringBuilder sb, int index, HandlerSpec h, bool forceAsync, List<string> middleware)
    {
        var isAsync = IsAsync(h, forceAsync);
        sb.AppendLine(isAsync
            ? $"    private static async global::System.Threading.Tasks.Task InvokeScheduledAsync_{index}(global::Cloudflare.Workers.WorkerContext context, global::Cloudflare.Workers.CronContext cron)"
            : $"    private static void InvokeScheduled_{index}(global::Cloudflare.Workers.WorkerContext context, global::Cloudflare.Workers.CronContext cron)");
        sb.AppendLine("    {");
        sb.AppendLine($"        context.SetHandler({Lit(h.HandlerName)});");
        if (middleware.Count == 0)
        {
            var target = HandlerTarget(h, "context", sb, "        ");
            var call = Call(h, target, "context", null);
            sb.AppendLine(h.Return is ReturnKind.Void ? $"        {call};" : $"        await {call};");
        }
        else
        {
            sb.AppendLine("        global::Cloudflare.Workers.WorkerDelegate pipeline = async ctx =>");
            sb.AppendLine("        {");
            var target = HandlerTarget(h, "ctx", sb, "            ");
            var call = Call(h, target, "ctx", null);
            sb.AppendLine(h.Return is ReturnKind.Void ? $"            {call};" : $"            await {call};");
            sb.AppendLine("        };");
            EmitChain(sb, middleware);
            sb.AppendLine("        await pipeline(context);");
        }

        sb.AppendLine("    }");
    }

    private static void EmitQueue(StringBuilder sb, int index, HandlerSpec h, bool forceAsync, List<string> middleware)
    {
        var isAsync = IsAsync(h, forceAsync);
        var single = h.Parameters.Any(p => p.Kind == ParameterKind.QueueMessage);
        var body = h.Parameters.First(p => p.Kind is ParameterKind.QueueBatch or ParameterKind.QueueMessage).TypeKey;
        var batchType = $"global::Cloudflare.Workers.QueueBatch<{body}>";
        sb.AppendLine(isAsync
            ? $"    private static async global::System.Threading.Tasks.Task<byte[]> InvokeQueueAsync_{index}(global::Cloudflare.Workers.WorkerContext context, byte[] batchFrame)"
            : $"    private static byte[] InvokeQueue_{index}(global::Cloudflare.Workers.WorkerContext context, byte[] batchFrame)");
        sb.AppendLine("    {");
        sb.AppendLine($"        context.SetHandler({Lit(h.HandlerName)});");
        sb.AppendLine($"        {batchType} batch;");
        sb.AppendLine("        try");
        sb.AppendLine("        {");
        sb.AppendLine($"            batch = {batchType}.Parse(batchFrame, global::Cloudflare.Workers.Generated.WorkerJsonExtensions.Info<{body}>(), context);");
        sb.AppendLine("        }");
        sb.AppendLine("        catch (global::System.Exception e)");
        sb.AppendLine("        {");
        sb.AppendLine("            context.LogFailure(e);");
        sb.AppendLine("            return global::System.Text.Encoding.UTF8.GetBytes(\"error\");");
        sb.AppendLine("        }");
        sb.AppendLine();
        sb.AppendLine("        if (batch.Messages.Count == 0) return batch.Instructions(false); // nothing decodable: the handler is not called, the undecodable messages are retried");
        sb.AppendLine("        var failed = false;");
        // The terminal step: the handler once for the batch, or once per message with its own failure handling.
        var awaitText = isAsync && h.Return is not ReturnKind.Void ? "await " : string.Empty;
        string Terminal(string c, string indent)
        {
            var t = new StringBuilder();
            var target = HandlerTarget(h, c, t, indent);
            if (single)
            {
                t.AppendLine($"{indent}foreach (var message in batch.Messages)");
                t.AppendLine($"{indent}{{");
                t.AppendLine($"{indent}    try");
                t.AppendLine($"{indent}    {{");
                t.AppendLine($"{indent}        {awaitText}{Call(h, target, c, "message")};");
                t.AppendLine($"{indent}        message.AckUnlessRetried();");
                t.AppendLine($"{indent}    }}");
                t.AppendLine($"{indent}    catch (global::System.Exception e)");
                t.AppendLine($"{indent}    {{");
                t.AppendLine($"{indent}        {c}.LogFailure(e);");
                t.AppendLine($"{indent}        message.RetryUnlessAcked(); // an explicit Ack() is never overridden by the exception that follows");
                t.AppendLine($"{indent}    }}");
                t.AppendLine($"{indent}}}");
            }
            else t.AppendLine($"{indent}{awaitText}{Call(h, target, c, null)};");
            return t.ToString();
        }

        sb.AppendLine("        try");
        sb.AppendLine("        {");
        if (middleware.Count == 0)
        {
            sb.Append(Terminal("context", "            "));
        }
        else
        {
            sb.AppendLine("            global::Cloudflare.Workers.WorkerDelegate pipeline = async ctx =>");
            sb.AppendLine("            {");
            sb.Append(Terminal("ctx", "                "));
            sb.AppendLine("            };");
            var chain = new StringBuilder();
            EmitChain(chain, middleware);
            sb.Append(chain.ToString().Replace("\n        ", "\n            ").Insert(0, "    "));
            sb.AppendLine("            await pipeline(context);");
        }

        sb.AppendLine("        }");
        sb.AppendLine("        catch (global::System.Exception e)");
        sb.AppendLine("        {");
        sb.AppendLine("            failed = true;");
        sb.AppendLine("            context.LogFailure(e);");
        sb.AppendLine("        }");
        sb.AppendLine();
        sb.AppendLine("        return batch.Instructions(failed);");
        sb.AppendLine("    }");
    }

    internal static string ServiceFactoryName(string typeName) => "global::Cloudflare.Workers.Generated.ServiceFactory.Create_" + Mangle(typeName);

    internal static string Mangle(string typeName)
    {
        var sb = new StringBuilder();
        foreach (var c in typeName.StartsWith("global::", StringComparison.Ordinal) ? typeName.Substring(8) : typeName) sb.Append(char.IsLetterOrDigit(c) ? c : '_');
        return sb.ToString();
    }

    private static string ClrType(SegmentSpec s)
    {
        var baseType = s.Kind == SegmentKind.CatchAll ? "string" : s.TypeConstraint switch
        {
            "int" => "int",
            "long" => "long",
            "guid" => "global::System.Guid",
            "bool" => "bool",
            _ => "string",
        };
        return s.Optional ? baseType + "?" : baseType;
    }

    private static string CheckExpression(SegmentSpec s, string span)
    {
        var checks = new List<string>();
        foreach (var c in s.Constraints)
        {
            switch (c.Name)
            {
                case "int": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.IsInt({span})"); break;
                case "long": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.IsLong({span})"); break;
                case "guid": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.IsGuid({span})"); break;
                case "bool": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.IsBool({span})"); break;
                case "alpha": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.IsAlpha({span})"); break;
                case "minlength": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.MinLength({span}, {c.Argument})"); break;
                case "maxlength": checks.Add($"global::Cloudflare.Workers.Internal.RouteValues.MaxLength({span}, {c.Argument})"); break;
            }
        }

        return checks.Count == 0 ? "true" : string.Join(" && ", checks);
    }

    private static string ConvertExpression(SegmentSpec s, string span) => s.Kind == SegmentKind.CatchAll ? $"global::Cloudflare.Workers.Internal.RouteValues.Decode({span})" : s.TypeConstraint switch
    {
        "int" => $"global::Cloudflare.Workers.Internal.RouteValues.ToInt({span})",
        "long" => $"global::Cloudflare.Workers.Internal.RouteValues.ToLong({span})",
        "guid" => $"global::Cloudflare.Workers.Internal.RouteValues.ToGuid({span})",
        "bool" => $"global::Cloudflare.Workers.Internal.RouteValues.ToBool({span})",
        _ => $"global::Cloudflare.Workers.Internal.RouteValues.Decode({span})",
    };

    private static string Local(SegmentSpec s) => "v_" + s.Text;

    private static void EmitMatch(StringBuilder sb, int index, RouteEntry entry, bool bind)
    {
        var segments = entry.Segments;
        var values = segments.Where(s => s.Kind != SegmentKind.Literal).ToList();
        if (bind)
        {
            var args = new List<string> { "global::System.ReadOnlySpan<char> path" };
            args.AddRange(values.Select(v => $"out {ClrType(v)} {Local(v)}"));
            sb.AppendLine($"    private static void Bind_{index}({string.Join(", ", args)})");
        }
        else sb.AppendLine($"    private static bool Match_{index}(global::System.ReadOnlySpan<char> path)");

        sb.AppendLine("    {");
        if (bind)
        {
            foreach (var v in values) sb.AppendLine($"        {Local(v)} = default!;");
        }

        sb.AppendLine("        var r = new global::Cloudflare.Workers.Internal.RouteSegments(path);");
        sb.AppendLine("        global::System.ReadOnlySpan<char> s;");
        foreach (var seg in segments)
        {
            switch (seg.Kind)
            {
                case SegmentKind.Literal:
                    if (!bind) sb.AppendLine($"        if (!r.TryNext(out s) || !global::System.MemoryExtensions.Equals(s, {Lit(seg.Text)}, global::System.StringComparison.OrdinalIgnoreCase)) return false;");
                    else sb.AppendLine("        r.TryNext(out s);");
                    break;
                case SegmentKind.CatchAll:
                    sb.AppendLine("        s = r.TakeRest();");
                    if (bind) sb.AppendLine($"        {Local(seg)} = {ConvertExpression(seg, "s")};");
                    break;
                default:
                    if (seg.Optional)
                    {
                        sb.AppendLine("        if (r.TryNext(out s))");
                        sb.AppendLine("        {");
                        if (!bind) sb.AppendLine($"            if (s.IsEmpty || !({CheckExpression(seg, "s")})) return false;");
                        else sb.AppendLine($"            {Local(seg)} = {ConvertExpression(seg, "s")};");
                        sb.AppendLine("        }");
                    }
                    else if (!bind)
                    {
                        sb.AppendLine($"        if (!r.TryNext(out s) || s.IsEmpty || !({CheckExpression(seg, "s")})) return false;");
                    }
                    else
                    {
                        sb.AppendLine("        r.TryNext(out s);");
                        sb.AppendLine($"        {Local(seg)} = {ConvertExpression(seg, "s")};");
                    }

                    break;
            }
        }

        if (!bind) sb.AppendLine("        return r.AtEnd;");
        sb.AppendLine("    }");
    }

    private static void EmitInvoke(StringBuilder sb, int index, RouteEntry entry, bool forceAsync, List<string> middleware)
    {
        var h = entry.Handler;
        var values = entry.Segments.Where(s => s.Kind != SegmentKind.Literal).ToList();
        var isAsync = IsAsync(h, forceAsync);
        sb.AppendLine(isAsync
            ? $"    private static async global::System.Threading.Tasks.Task<global::Cloudflare.Workers.WorkerResponse> InvokeAsync_{index}(global::Cloudflare.Workers.WorkerContext context)"
            : $"    private static global::Cloudflare.Workers.WorkerResponse Invoke_{index}(global::Cloudflare.Workers.WorkerContext context)");
        sb.AppendLine("    {");
        sb.AppendLine("        var request = context.Request!;");
        sb.AppendLine($"        context.SetHandler({Lit(h.HandlerName)});");
        var bindArgs = new List<string> { "global::System.MemoryExtensions.AsSpan(request.Path)" };
        bindArgs.AddRange(values.Select(v => $"out var {Local(v)}"));
        if (values.Count > 0) sb.AppendLine($"        Bind_{index}({string.Join(", ", bindArgs)});");

        // The statements that run the handler and store its response in <c>c.Response</c> (c is the context, or the lambda parameter inside a middleware chain).
        void HandlerBody(string c, string indent, bool inLambda)
        {
            var callArgs = new List<string>();
            foreach (var p in h.Parameters)
            {
                switch (p.Kind)
                {
                    case ParameterKind.Request: callArgs.Add("request"); break;
                    case ParameterKind.Context: callArgs.Add(c); break;
                    case ParameterKind.Cancellation: callArgs.Add(c + ".CancellationToken"); break;
                    default:
                        var seg = values.First(s => string.Equals(s.Text, p.Name, StringComparison.OrdinalIgnoreCase));
                        // A string parameter accepts any segment: take its text form.
                        callArgs.Add(p.TypeKey == "string" && ClrType(seg).TrimEnd('?') != "string" ? Local(seg) + "?.ToString()" : Local(seg));
                        break;
                }
            }

            var target = HandlerTarget(h, c, sb, indent);
            var call = $"{target}.{h.MethodName}({string.Join(", ", callArgs)})";
            _ = inLambda;
            switch (h.Return)
            {
                case ReturnKind.Response: sb.AppendLine($"{indent}{c}.Response = {call};"); break;
                case ReturnKind.Void:
                    sb.AppendLine($"{indent}{call};");
                    sb.AppendLine($"{indent}{c}.Response = request.CreateResponse(global::System.Net.HttpStatusCode.NoContent);");
                    break;
                case ReturnKind.TaskResponse:
                case ReturnKind.ValueTaskResponse: sb.AppendLine($"{indent}{c}.Response = await {call};"); break;
                case ReturnKind.Poco:
                case ReturnKind.TaskPoco:
                case ReturnKind.ValueTaskPoco:
                    // Return a POCO as JSON (spec §7.2): 200 with the source-generated serializer; the value null is a 204.
                    sb.AppendLine($"{indent}var value = {(h.Return == ReturnKind.Poco ? string.Empty : "await ")}{call};");
                    sb.AppendLine($"{indent}var response = request.CreateResponse();");
                    sb.AppendLine($"{indent}if (value is null) response.StatusCode = global::System.Net.HttpStatusCode.NoContent;");
                    sb.AppendLine($"{indent}else global::Cloudflare.Workers.Generated.WorkerJsonExtensions.WriteAsJson<{h.PocoType}>(response, value);");
                    sb.AppendLine($"{indent}{c}.Response = response;");
                    break;
                default:
                    sb.AppendLine($"{indent}await {call};");
                    sb.AppendLine($"{indent}{c}.Response = request.CreateResponse(global::System.Net.HttpStatusCode.NoContent);");
                    break;
            }
        }

        if (middleware.Count == 0)
        {
            HandlerBody("context", "        ", false);
            sb.AppendLine("        return context.Response!;");
        }
        else
        {
            sb.AppendLine("        global::Cloudflare.Workers.WorkerDelegate pipeline = async ctx =>");
            sb.AppendLine("        {");
            HandlerBody("ctx", "            ", true);
            sb.AppendLine("        };");
            EmitChain(sb, middleware);
            sb.AppendLine("        await pipeline(context);");
            sb.AppendLine("        return context.Response ?? request.CreateResponse(global::System.Net.HttpStatusCode.NoContent);");
        }

        sb.AppendLine("    }");
    }
}
