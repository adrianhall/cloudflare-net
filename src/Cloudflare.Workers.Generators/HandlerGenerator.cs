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

        var inputs = handlers.Combine(context.CompilationProvider.Select(static (c, _) => c.AssemblyName ?? "Worker"));
        context.RegisterSourceOutput(inputs, static (spc, input) => Emit(spc, input.Left, input.Right));
    }

    // ---------------------------------------------------------------- extraction

    private static HandlerSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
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
        var unsupportedTrigger = false;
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
                else if (attrName is "CronTriggerAttribute" or "QueueConsumerAttribute")
                {
                    triggerCount++;
                    unsupportedTrigger = true;
                }
            }
        }

        var parameterCountWithTrigger = method.Parameters.Count(p => p.GetAttributes().Any(a => a.AttributeClass?.Name is "HttpRouteAttribute" or "CronTriggerAttribute" or "QueueConsumerAttribute"));
        if (parameterCountWithTrigger != 1)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.MissingTrigger.Id, $"{name}|{parameterCountWithTrigger}", location));
        }
        else if (unsupportedTrigger)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Handler '{name}': this trigger kind is not supported yet (only [HttpRoute] is).", location));
        }

        // Return type.
        var returnKind = ClassifyReturn(method.ReturnType);
        if (returnKind == ReturnKind.Invalid)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Handler '{name}' must return void, WorkerResponse, Task, Task<WorkerResponse>, ValueTask or ValueTask<WorkerResponse>.", location));
        }

        // Constructor of the declaring type.
        var type = method.ContainingType;
        var ctor = ConstructorKind.Invalid;
        if (method.IsStatic) ctor = ConstructorKind.Static;
        else if (type.IsAbstract) ctor = ConstructorKind.Invalid;
        else
        {
            foreach (var c in type.InstanceConstructors)
            {
                if (c.DeclaredAccessibility is Accessibility.Private or Accessibility.Protected) continue;
                if (c.Parameters.Length == 0) ctor = ConstructorKind.Parameterless;
                else if (c.Parameters.Length == 1 && c.Parameters[0].Type.ToDisplayString() == "Cloudflare.Workers.WorkerContext" && ctor != ConstructorKind.Parameterless) ctor = ConstructorKind.WithContext;
            }

            if (ctor == ConstructorKind.Invalid)
            {
                diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Handler class '{type.Name}' needs an accessible parameterless constructor or one taking a WorkerContext.", location));
            }
        }

        // Parameters.
        var parameters = new List<ParameterSpec>();
        foreach (var parameter in method.Parameters)
        {
            var display = parameter.Type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
            var isTrigger = parameter.GetAttributes().Any(a => a.AttributeClass?.Name is "HttpRouteAttribute" or "CronTriggerAttribute" or "QueueConsumerAttribute");
            var nullable = parameter.Type.NullableAnnotation == NullableAnnotation.Annotated || parameter.Type.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T;
            if (isTrigger)
            {
                if (display != "Cloudflare.Workers.WorkerRequest" && !unsupportedTrigger)
                {
                    diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [HttpRoute] parameter '{parameter.Name}' of handler '{name}' must be a WorkerRequest.", location));
                }

                parameters.Add(new ParameterSpec(ParameterKind.Request, parameter.Name, "request", false));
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
            ctor,
            returnKind,
            new EquatableArray<RouteSpec>(routes.ToArray()),
            new EquatableArray<ParameterSpec>(parameters.ToArray()),
            new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()));
    }

    private static ReturnKind ClassifyReturn(ITypeSymbol type)
    {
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
            default: return ReturnKind.Invalid;
        }
    }

    // ---------------------------------------------------------------- emission

    private sealed record RouteEntry(HandlerSpec Handler, RouteSpec Route, SegmentSpec[] Segments);

    private static void Emit(SourceProductionContext context, ImmutableArray<HandlerSpec> handlers, string assemblyName)
    {
        // Stable order: type, method (metadata names), then the attribute order inside a handler.
        var ordered = handlers.OrderBy(h => h.TypeName, StringComparer.Ordinal).ThenBy(h => h.MethodName, StringComparer.Ordinal).ToList();
        foreach (var handler in ordered)
        {
            foreach (var d in handler.Diagnostics) Report(context, d);
        }

        var good = ordered.Where(h => !h.HasErrors).ToList();
        var entries = new List<RouteEntry>();
        foreach (var h in good)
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
                    context.ReportDiagnostic(Diagnostic.Create(Descriptors.AmbiguousRoute, null, entry.Route.Method + " " + entry.Route.Template, other.Route.Method + " " + other.Route.Template + " (" + other.Handler.HandlerName + ")"));
                    break;
                }

                seen[key] = entry;
            }
        }

        entries = entries.Where(e => !conflicted.Contains(e)).ToList();
        entries.Sort(CompareEntries);

        context.AddSource("CloudflareManifest.g.cs", EmitManifest(assemblyName, entries));
        if (entries.Count > 0) context.AddSource("CloudflareDispatcher.g.cs", EmitDispatcher(entries));
    }

    private static void Report(SourceProductionContext context, DiagnosticSpec d)
    {
        var location = d.Location?.ToLocation();
        if (d.Id == Descriptors.MissingTrigger.Id)
        {
            var parts = d.Argument.Split('|');
            context.ReportDiagnostic(Diagnostic.Create(Descriptors.MissingTrigger, location, parts[0], parts[1]));
        }
        else context.ReportDiagnostic(Diagnostic.Create(Descriptors.CannotBind, location, d.Argument));
    }

    private static int CompareEntries(RouteEntry a, RouteEntry b)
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

    private static string EmitManifest(string assemblyName, List<RouteEntry> entries)
    {
        // One manifest entry per (handler, route template); methods of the same template merge.
        var groups = entries
            .GroupBy(e => e.Handler.TypeName + "." + e.Handler.MethodName + "|" + e.Route.Template)
            .OrderBy(g => g.Key, StringComparer.Ordinal)
            .ToList();
        var sb = new StringBuilder();
        sb.Append("{\"version\":1,\"worker\":").Append(Json(assemblyName)).Append(",\"http\":[");
        for (var i = 0; i < groups.Count; i++)
        {
            var first = groups[i].First();
            if (i > 0) sb.Append(',');
            sb.Append("{\"name\":").Append(Json(first.Handler.HandlerName))
              .Append(",\"methods\":[").Append(string.Join(",", groups[i].Select(e => e.Route.Method).Distinct().OrderBy(m => m, StringComparer.Ordinal).Select(Json))).Append(']')
              .Append(",\"route\":").Append(Json(first.Route.Template))
              .Append(",\"async\":").Append(first.Handler.IsAsync ? "true" : "false").Append('}');
        }

        sb.Append("]}");
        // "*/" must not end the comment early (catch-all routes contain "{*name}").
        var json = sb.ToString().Replace("*/", "*\\/");
        return "// <auto-generated/>\n// Read by the Cloudflare.Workers.Sdk packaging tools (DEC-76). The #if false block is never compiled.\n#if false\n/*cfw-manifest-start*/" + json + "/*cfw-manifest-end*/\n#endif\n";
    }

    private static string Json(string value)
    {
        var sb = new StringBuilder("\"");
        foreach (var c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }

        return sb.Append('"').ToString();
    }

    private static string Lit(string value) => "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";

    private static string EmitDispatcher(List<RouteEntry> entries)
    {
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
            var code = (i << 1) | (e.Handler.IsAsync ? 1 : 0);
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
            if (!entries[i].Handler.IsAsync) sb.AppendLine($"            case {i}: return Invoke_{i}(context);");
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
            if (entries[i].Handler.IsAsync) sb.AppendLine($"            case {i}: return InvokeAsync_{i}(context);");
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

        for (var i = 0; i < entries.Count; i++)
        {
            sb.AppendLine();
            EmitMatch(sb, i, entries[i], bind: false);
            sb.AppendLine();
            EmitMatch(sb, i, entries[i], bind: true);
            sb.AppendLine();
            EmitInvoke(sb, i, entries[i]);
        }

        sb.AppendLine("}");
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

    private static void EmitInvoke(StringBuilder sb, int index, RouteEntry entry)
    {
        var h = entry.Handler;
        var values = entry.Segments.Where(s => s.Kind != SegmentKind.Literal).ToList();
        var isAsync = h.IsAsync;
        sb.AppendLine(isAsync
            ? $"    private static async global::System.Threading.Tasks.Task<global::Cloudflare.Workers.WorkerResponse> InvokeAsync_{index}(global::Cloudflare.Workers.WorkerContext context)"
            : $"    private static global::Cloudflare.Workers.WorkerResponse Invoke_{index}(global::Cloudflare.Workers.WorkerContext context)");
        sb.AppendLine("    {");
        sb.AppendLine("        var request = context.Request!;");
        var bindArgs = new List<string> { "global::System.MemoryExtensions.AsSpan(request.Path)" };
        bindArgs.AddRange(values.Select(v => $"out var {Local(v)}"));
        if (values.Count > 0) sb.AppendLine($"        Bind_{index}({string.Join(", ", bindArgs)});");

        var callArgs = new List<string>();
        foreach (var p in h.Parameters)
        {
            switch (p.Kind)
            {
                case ParameterKind.Request: callArgs.Add("request"); break;
                case ParameterKind.Context: callArgs.Add("context"); break;
                case ParameterKind.Cancellation: callArgs.Add("context.CancellationToken"); break;
                default:
                    var seg = values.First(s => string.Equals(s.Text, p.Name, StringComparison.OrdinalIgnoreCase));
                    // A string parameter accepts any segment: take its text form.
                    callArgs.Add(p.TypeKey == "string" && ClrType(seg).TrimEnd('?') != "string" ? Local(seg) + "?.ToString()" : Local(seg));
                    break;
            }
        }

        string target;
        if (h.IsStatic) target = h.TypeName;
        else
        {
            sb.AppendLine(h.Constructor == ConstructorKind.WithContext
                ? $"        var handler = new {h.TypeName}(context);"
                : $"        var handler = new {h.TypeName}();");
            target = "handler";
        }

        var call = $"{target}.{h.MethodName}({string.Join(", ", callArgs)})";
        switch (h.Return)
        {
            case ReturnKind.Response: sb.AppendLine($"        return {call};"); break;
            case ReturnKind.Void:
                sb.AppendLine($"        {call};");
                sb.AppendLine("        return request.CreateResponse(global::System.Net.HttpStatusCode.NoContent);");
                break;
            case ReturnKind.TaskResponse:
            case ReturnKind.ValueTaskResponse: sb.AppendLine($"        return await {call};"); break;
            default:
                sb.AppendLine($"        await {call};");
                sb.AppendLine("        return request.CreateResponse(global::System.Net.HttpStatusCode.NoContent);");
                break;
        }

        sb.AppendLine("    }");
    }
}
