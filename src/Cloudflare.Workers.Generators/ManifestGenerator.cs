using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// Writes the build manifest the Node packaging tool reads (DEC-76): handlers (with their sync/async flag) and the Env bindings, as JSON between
/// <c>/*cfw-manifest-start*/</c> and <c>/*cfw-manifest-end*/</c> inside an <c>#if false</c> block of <c>CloudflareManifest.g.cs</c>. It is always emitted, so a
/// missing manifest means the generator did not run. It reports no diagnostics (the handler and env generators do).
/// </summary>
[Generator]
internal sealed class ManifestGenerator : IIncrementalGenerator
{
    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var handlers = context.SyntaxProvider
            .ForAttributeWithMetadataName(
                "Cloudflare.Workers.CloudflareWorkerAttribute",
                static (node, _) => node is MethodDeclarationSyntax,
                static (ctx, ct) => HandlerGenerator.Extract(ctx, ct))
            .WithTrackingName(HandlerGenerator.TrackingNames.Handlers)
            .Collect();
        var envs = context.SyntaxProvider
            .ForAttributeWithMetadataName(EnvGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => EnvGenerator.Extract(ctx, ct))
            .Collect();
        var objects = context.SyntaxProvider
            .ForAttributeWithMetadataName(DurableObjectGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => DurableObjectGenerator.Extract(ctx, ct))
            .Collect();
        var workflows = context.SyntaxProvider
            .ForAttributeWithMetadataName(WorkflowGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => WorkflowGenerator.Extract(ctx, ct))
            .Collect();
        var inputs = handlers.Combine(objects).Combine(envs).Combine(context.CompilationProvider.Select(static (c, _) => c.AssemblyName ?? "Worker")).Combine(HandlerGenerator.MiddlewareProvider(context)).Combine(workflows);
        context.RegisterSourceOutput(inputs, static (spc, input) =>
        {
            var handlerList = input.Left.Left.Left.Left.Left;
            var (scheduled, queues) = HandlerGenerator.BuildTriggers(handlerList, null);
            var middleware = HandlerGenerator.Middleware(input.Left.Right, null);
            spc.AddSource("CloudflareManifest.g.cs", Render(input.Left.Left.Right, HandlerGenerator.BuildEntries(handlerList, null), input.Left.Left.Left.Right, scheduled, queues, middleware.Count > 0, DurableObjectGenerator.Ordered(input.Left.Left.Left.Left.Right), WorkflowGenerator.Ordered(input.Right)));
        });
    }

    internal static string Render(string assemblyName, List<HandlerGenerator.RouteEntry> entries, ImmutableArray<EnvSpec> envs, List<HandlerSpec> scheduled, List<HandlerSpec> queues, bool forceAsync, List<DoSpec> objects, List<WorkflowSpec>? workflows = null)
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
              .Append(",\"async\":").Append(HandlerGenerator.IsAsync(first.Handler, forceAsync) ? "true" : "false").Append('}');
        }

        sb.Append("],\"scheduled\":[");
        for (var i = 0; i < scheduled.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append("{\"name\":").Append(Json(scheduled[i].HandlerName)).Append(",\"index\":").Append(i)
              .Append(",\"cron\":").Append(Json(scheduled[i].CronSchedule!))
              .Append(",\"async\":").Append(HandlerGenerator.IsAsync(scheduled[i], forceAsync) ? "true" : "false").Append('}');
        }

        sb.Append("],\"queues\":[");
        for (var i = 0; i < queues.Count; i++)
        {
            var q = queues[i].Queue!;
            if (i > 0) sb.Append(',');
            sb.Append("{\"name\":").Append(Json(queues[i].HandlerName)).Append(",\"index\":").Append(i)
              .Append(",\"queue\":").Append(Json(q.Queue))
              .Append(",\"maxBatchSize\":").Append(q.MaxBatchSize)
              .Append(",\"maxBatchTimeout\":").Append(q.MaxBatchTimeoutSeconds)
              .Append(",\"maxRetries\":").Append(q.MaxRetries);
            if (q.DeadLetterQueue is not null) sb.Append(",\"deadLetterQueue\":").Append(Json(q.DeadLetterQueue));
            sb.Append(",\"async\":").Append(HandlerGenerator.IsAsync(queues[i], forceAsync) ? "true" : "false").Append('}');
        }

        sb.Append("],\"durableObjects\":[");
        var bindingOf = (envs.Length == 1 && envs[0].Diagnostics.Length == 0 ? envs[0].Properties : default).Where(p => p.Kind == "do").GroupBy(p => p.Resource ?? string.Empty).ToDictionary(g => g.Key, g => g.OrderBy(p => p.EnvName, StringComparer.Ordinal).First().EnvName);
        for (var i = 0; i < objects.Count; i++)
        {
            var o = objects[i];
            if (i > 0) sb.Append(',');
            sb.Append("{\"class\":").Append(Json(o.Name)).Append(",\"typeId\":").Append(i);
            if (bindingOf.TryGetValue(o.Name, out var binding)) sb.Append(",\"binding\":").Append(Json(binding));
            sb.Append(",\"storage\":\"sqlite\"");
            if (o.RenamedFrom is not null) sb.Append(",\"renamedFrom\":").Append(Json(o.RenamedFrom));
            sb.Append(",\"rpc\":[");
            sb.Append(string.Join(",", o.Methods.Select(m => "{\"name\":" + Json(m.Name) + ",\"jsName\":" + Json(m.JsName) + ",\"id\":" + m.Id + ",\"async\":" + (m.IsAsync ? "true" : "false") + "}")));
            sb.Append("],\"hasFetch\":").Append(o.HasFetch ? "true" : "false").Append(",\"hasAlarm\":").Append(o.HasAlarm ? "true" : "false").Append(",\"hasWebSockets\":false}");
        }

        sb.Append("],\"workflows\":[");
        var wfBinding = (envs.Length == 1 && envs[0].Diagnostics.Length == 0 ? envs[0].Properties : default).Where(p => p.Kind == "wf").GroupBy(p => p.Resource ?? string.Empty).ToDictionary(g => g.Key, g => g.OrderBy(p => p.EnvName, StringComparer.Ordinal).First().EnvName);
        var wfList = workflows ?? [];
        for (var i = 0; i < wfList.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append("{\"class\":").Append(Json(wfList[i].Name)).Append(",\"typeId\":").Append(i).Append(",\"name\":").Append(Json(wfList[i].WorkflowName));
            if (wfBinding.TryGetValue(wfList[i].Name, out var wfb)) sb.Append(",\"binding\":").Append(Json(wfb));
            sb.Append('}');
        }

        sb.Append("],\"bindings\":[");
        var bindings = envs.Length == 1 && envs[0].Diagnostics.Length == 0 ? envs[0].Properties.OrderBy(p => p.EnvName, StringComparer.Ordinal).ToList() : new List<EnvPropertySpec>();
        for (var i = 0; i < bindings.Count; i++)
        {
            var p = bindings[i];
            if (i > 0) sb.Append(',');
            sb.Append("{\"name\":").Append(Json(p.EnvName));
            switch (p.Kind)
            {
                case "d1": sb.Append(",\"type\":\"d1\",\"database\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "kv": sb.Append(",\"type\":\"kv\",\"namespace\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "r2": sb.Append(",\"type\":\"r2\",\"bucket\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "queue": sb.Append(",\"type\":\"queue\",\"queue\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "service": sb.Append(",\"type\":\"service\",\"worker\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "do": sb.Append(",\"type\":\"durableObject\",\"class\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "wf": sb.Append(",\"type\":\"workflow\",\"class\":").Append(Json(p.Resource ?? string.Empty)); break;
                case "var":
                    sb.Append(",\"type\":\"var\"");
                    if (p.Default is not null) sb.Append(",\"default\":").Append(Json(p.Default));
                    break;
                default: sb.Append(",\"type\":\"secret\""); break;
            }

            sb.Append('}');
        }

        sb.Append("]}");
        // "*/" must not end the comment early (catch-all routes contain "{*name}").
        var json = sb.ToString().Replace("*/", "*\\/");
        return "// <auto-generated/>\n// Read by the Cloudflare.Workers.Sdk packaging tools (DEC-76). The #if false block is never compiled.\n#if false\n/*cfw-manifest-start*/" + json + "/*cfw-manifest-end*/\n#endif\n"
            + "namespace Cloudflare.Workers.Generated\n{\n    // Keeps the namespace (a global using of the SDK) resolvable in every project.\n    internal static class GeneratedNamespace\n    {\n    }\n}\n";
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
}
