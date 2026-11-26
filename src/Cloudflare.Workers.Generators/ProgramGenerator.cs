using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record CtorParam(string Type, string? LoggerArgument);

internal sealed record ServiceRegistration(string Lifetime, string Service, string Implementation, EquatableArray<CtorParam> Parameters, bool HasConstructor, bool Conditional, bool IsAbstract, LocationInfo? Location);

internal sealed record HandlerClass(string Type, EquatableArray<CtorParam> Parameters, bool HasConstructor, bool IsAbstract, LocationInfo? Location);

/// <summary>
/// Reads the service registrations of <c>Program.cs</c> (<c>builder.Services.AddSingleton/AddScoped/AddTransient</c> markers) and generates
/// <c>ServiceFactory</c>: direct constructor calls, no container (DEC-09). Handler classes get a <c>Create_*</c> method that injects services,
/// the user's <c>Env</c>, <c>ILogger&lt;T&gt;</c>, <c>IFetch</c>, <c>TimeProvider</c> and <c>WorkerContext</c>. Conditional or looped registrations, a
/// missing or cyclic dependency, and a singleton that needs per-invocation state are <c>CFW0010</c>.
/// </summary>
[Generator]
internal sealed class ProgramGenerator : IIncrementalGenerator
{
    private const string Registrations = "Cloudflare.Workers.ServiceRegistrations";
    private const string Context = "global::Cloudflare.Workers.WorkerContext";
    private const string FetchInterface = "global::Cloudflare.Workers.Http.IFetch";
    private const string LoggerInterface = "global::Cloudflare.Workers.Logging.ILogger";

    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var registrations = context.SyntaxProvider
            .CreateSyntaxProvider(
                static (node, _) => node is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name: GenericNameSyntax g } } && (g.Identifier.Text is "AddSingleton" or "AddScoped" or "AddTransient"),
                static (ctx, ct) => ExtractRegistration(ctx, ct))
            .Where(static r => r is not null)
            .Select(static (r, _) => r!)
            .WithTrackingName("Registrations")
            .Collect();
        var handlers = context.SyntaxProvider
            .ForAttributeWithMetadataName("Cloudflare.Workers.CloudflareWorkerAttribute", static (node, _) => node is MethodDeclarationSyntax, static (ctx, _) => ExtractHandlerClass(ctx))
            .Where(static h => h is not null)
            .Select(static (h, _) => h!)
            .Collect();
        var env = context.SyntaxProvider
            .ForAttributeWithMetadataName(EnvGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, _) => ((INamedTypeSymbol)ctx.TargetSymbol).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat))
            .Collect();
        var middleware = HandlerGenerator.MiddlewareProvider(context);
        var handlersAndMiddleware = handlers.Combine(middleware).Select(static (x, _) => x.Left.AddRange(x.Right.Select(m => new HandlerClass(m.Type, m.Parameters, m.HasConstructor, m.IsAbstract, m.Location))));
        var inputs = registrations.Combine(handlersAndMiddleware).Combine(env);
        context.RegisterSourceOutput(inputs, static (spc, input) => Emit(spc, input.Left.Left, input.Left.Right, input.Right));
    }

    private static ServiceRegistration? ExtractRegistration(GeneratorSyntaxContext ctx, CancellationToken ct)
    {
        var invocation = (InvocationExpressionSyntax)ctx.Node;
        if (ctx.SemanticModel.GetSymbolInfo(invocation, ct).Symbol is not IMethodSymbol method || method.ContainingType.ToDisplayString() != Registrations) return null;
        var name = ((GenericNameSyntax)((MemberAccessExpressionSyntax)invocation.Expression).Name).Identifier.Text;
        var service = method.TypeArguments[0];
        var implementation = method.TypeArguments.Length > 1 ? method.TypeArguments[1] : service;
        var (parameters, hasCtor) = Constructor(implementation);
        return new ServiceRegistration(
            name.Substring(3),
            Fq(service),
            Fq(implementation),
            parameters,
            hasCtor,
            IsConditional(invocation),
            implementation.IsAbstract || implementation.TypeKind == TypeKind.Interface,
            LocationInfo.From(invocation.GetLocation()));
    }

    private static HandlerClass? ExtractHandlerClass(GeneratorAttributeSyntaxContext ctx)
    {
        var method = (IMethodSymbol)ctx.TargetSymbol;
        if (method.IsStatic) return null;
        var type = method.ContainingType;
        var (parameters, hasCtor) = Constructor(type);
        return new HandlerClass(Fq(type), parameters, hasCtor, type.IsAbstract, LocationInfo.From(type.Locations.FirstOrDefault()));
    }

    internal static (EquatableArray<CtorParam>, bool) Constructor(ITypeSymbol type)
    {
        if (type is not INamedTypeSymbol named) return (default, false);
        var ctor = named.InstanceConstructors
            .Where(c => c.DeclaredAccessibility is Accessibility.Public or Accessibility.Internal)
            .OrderByDescending(c => c.Parameters.Length)
            .FirstOrDefault();
        if (ctor is null) return (default, false);
        var list = new List<CtorParam>();
        foreach (var p in ctor.Parameters)
        {
            var t = p.Type.WithNullableAnnotation(NullableAnnotation.None);
            string? loggerArg = null;
            if (t is INamedTypeSymbol { IsGenericType: true } g && g.OriginalDefinition.ToDisplayString() == "Cloudflare.Workers.Logging.ILogger<T>") loggerArg = Fq(g.TypeArguments[0]);
            list.Add(new CtorParam(Fq(t), loggerArg));
        }

        return (new EquatableArray<CtorParam>(list.ToArray()), true);
    }

    private static string Fq(ITypeSymbol type) => type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);

    private static bool IsConditional(SyntaxNode node)
    {
        for (var n = node.Parent; n is not null; n = n.Parent)
        {
            switch (n)
            {
                case IfStatementSyntax:
                case ElseClauseSyntax:
                case SwitchStatementSyntax:
                case SwitchSectionSyntax:
                case SwitchExpressionSyntax:
                case SwitchExpressionArmSyntax:
                case ForStatementSyntax:
                case ForEachStatementSyntax:
                case WhileStatementSyntax:
                case DoStatementSyntax:
                case TryStatementSyntax:
                case CatchClauseSyntax:
                case ConditionalExpressionSyntax:
                case ConditionalAccessExpressionSyntax:
                case LambdaExpressionSyntax:
                case AnonymousMethodExpressionSyntax:
                case LocalFunctionStatementSyntax:
                    return true;
                case BinaryExpressionSyntax b when b.IsKind(SyntaxKind.LogicalAndExpression) || b.IsKind(SyntaxKind.LogicalOrExpression) || b.IsKind(SyntaxKind.CoalesceExpression):
                    return true;
            }
        }

        return false;
    }

    private sealed class Resolver
    {
        private readonly Dictionary<string, ServiceRegistration> _services;
        private readonly Dictionary<string, int> _scopedSlots;
        private readonly string? _env;
        private readonly List<string> _errors;
        private readonly HashSet<string> _stack = new(StringComparer.Ordinal);

        internal Resolver(Dictionary<string, ServiceRegistration> services, Dictionary<string, int> scopedSlots, string? env, List<string> errors)
        {
            _services = services;
            _scopedSlots = scopedSlots;
            _env = env;
            _errors = errors;
        }

        internal string Construct(string type, EquatableArray<CtorParam> parameters, bool singleton)
        {
            if (!_stack.Add(type))
            {
                _errors.Add($"Cyclic dependency while constructing {type}.");
                return "default!";
            }

            var args = parameters.Select(p => Resolve(p, type, singleton)).ToList();
            _stack.Remove(type);
            return $"new {type}({string.Join(", ", args)})";
        }

        private string Resolve(CtorParam p, string forType, bool singleton)
        {
            var t = p.Type;
            if (t == Context)
            {
                if (singleton) return Captive(t, forType, "the invocation's WorkerContext");
                return "context";
            }

            if (_env is not null && t == _env)
            {
                if (singleton) return Captive(t, forType, "the per-invocation Env");
                return $"(({_env})context.EnvBase)";
            }

            if (p.LoggerArgument is not null) return $"new global::Cloudflare.Workers.Logging.Logger<{p.LoggerArgument}>({(singleton ? "null" : "context")})";
            if (t == LoggerInterface) return $"new global::Cloudflare.Workers.Logging.Logger(\"{forType.Replace("global::", string.Empty)}\", {(singleton ? "null" : "context")})";
            if (t == FetchInterface || t == "global::Cloudflare.Workers.Http.Fetch") return "global::Cloudflare.Workers.Http.Fetch.Default";
            if (t == "global::System.TimeProvider") return "global::Cloudflare.Workers.ServiceDefaults.TimeProvider";

            if (_services.TryGetValue(t, out var registration))
            {
                switch (registration.Lifetime)
                {
                    case "Singleton": return $"Singleton_{Index(t)}()";
                    case "Scoped":
                        if (singleton) return Captive(t, forType, "a scoped service");
                        return $"Scoped_{Index(t)}(context)";
                    default:
                        return Construct(registration.Implementation, registration.Parameters, singleton);
                }
            }

            _errors.Add($"Cannot resolve the constructor parameter of type {t} of {forType}: register it with builder.Services.Add…<{t.Replace("global::", string.Empty)}>(), or use a supported type (WorkerContext, the Env class, ILogger<T>, IFetch, TimeProvider).");
            return "default!";
        }

        private string Captive(string type, string forType, string what)
        {
            _errors.Add($"{forType} is a singleton but depends on {what} ({type}); a singleton lives for the isolate and cannot hold per-invocation state.");
            return "default!";
        }

        internal int Index(string service) => _scopedSlots.TryGetValue(service, out var i) ? i : _scopedSlots[service] = _scopedSlots.Count;
    }

    /// <summary>
    /// Finds the dependency cycles of the registration graph, whatever the lifetimes (a singleton or scoped service is constructed through its own method, so a cycle
    /// through them would recurse at run time). Depth-first with an in-progress set; each cycle is reported once, starting at its first service in ordinal order,
    /// and ends with that service again.
    /// </summary>
    internal static List<List<string>> FindCycles(Dictionary<string, ServiceRegistration> services)
    {
        var cycles = new List<List<string>>();
        var done = new HashSet<string>(StringComparer.Ordinal);
        var reported = new HashSet<string>(StringComparer.Ordinal);
        var path = new List<string>();

        void Visit(string service)
        {
            var at = path.IndexOf(service);
            if (at >= 0)
            {
                var cycle = path.GetRange(at, path.Count - at);
                var first = cycle.IndexOf(cycle.OrderBy(c => c, StringComparer.Ordinal).First());
                var rotated = cycle.Skip(first).Concat(cycle.Take(first)).ToList();
                if (reported.Add(string.Join("|", rotated))) cycles.Add(rotated.Append(rotated[0]).ToList());
                return;
            }

            if (!done.Add(service)) return;
            path.Add(service);
            foreach (var parameter in services[service].Parameters)
            {
                if (services.ContainsKey(parameter.Type)) Visit(parameter.Type);
            }

            path.RemoveAt(path.Count - 1);
        }

        foreach (var service in services.Keys.OrderBy(k => k, StringComparer.Ordinal)) Visit(service);
        return cycles;
    }

    private static void Emit(SourceProductionContext context, ImmutableArray<ServiceRegistration> registrations, ImmutableArray<HandlerClass> handlers, ImmutableArray<string> envs)
    {
        var errors = new List<(string Message, LocationInfo? Location)>();
        var services = new Dictionary<string, ServiceRegistration>(StringComparer.Ordinal);
        foreach (var r in registrations.OrderBy(r => r.Location?.FilePath, StringComparer.Ordinal).ThenBy(r => r.Location?.Span.Start))
        {
            if (r.Conditional)
            {
                errors.Add(($"The registration of {r.Service} is conditional or looped (inside an if, loop, switch, try, lambda or local function); registrations must be unconditional statements so they can be analysed.", r.Location));
                continue;
            }

            if (!r.HasConstructor || r.IsAbstract)
            {
                errors.Add(($"The implementation {r.Implementation} of {r.Service} must be a concrete class with an accessible constructor.", r.Location));
                continue;
            }

            if (services.ContainsKey(r.Service))
            {
                errors.Add(($"{r.Service} is registered more than once.", r.Location));
                continue;
            }

            services[r.Service] = r;
        }

        foreach (var cycle in FindCycles(services)) errors.Add(($"Cyclic dependency: {string.Join(" -> ", cycle.Select(t => t.Replace("global::", string.Empty)))}.", services[cycle[0]].Location));

        var slots = new Dictionary<string, int>(StringComparer.Ordinal);
        var local = new List<string>();
        var env = envs.Length == 1 ? envs[0] : null;
        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        sb.AppendLine("namespace Cloudflare.Workers.Generated;");
        sb.AppendLine();
        sb.AppendLine("internal static class ServiceFactory");
        sb.AppendLine("{");
        sb.AppendLine("    [global::System.Runtime.CompilerServices.ModuleInitializer]");
        sb.AppendLine("    internal static void RegisterReset() => global::Cloudflare.Workers.ServiceDefaults.RegisterSingletonReset(Reset);");
        sb.AppendLine();
        var resetLines = new List<string>();

        foreach (var service in services.Values.OrderBy(s => s.Service, StringComparer.Ordinal))
        {
            local.Clear();
            var resolver = new Resolver(services, slots, env, local);
            var index = resolver.Index(service.Service);
            switch (service.Lifetime)
            {
                case "Singleton":
                    var expr = resolver.Construct(service.Implementation, service.Parameters, singleton: true);
                    resetLines.Add($"        s_{index} = null;");
                    sb.AppendLine($"    private static {service.Service}? s_{index};");
                    sb.AppendLine($"    private static {service.Service} Singleton_{index}() => s_{index} ??= {expr};");
                    break;
                case "Scoped":
                    var scoped = resolver.Construct(service.Implementation, service.Parameters, singleton: false);
                    sb.AppendLine($"    private static {service.Service} Scoped_{index}(global::Cloudflare.Workers.WorkerContext context) => ({service.Service})(context.GetScoped({index}) ?? context.SetScoped({index}, {scoped}));");
                    break;
                default:
                    // Transient: constructed at each use; checked here so errors are reported once.
                    resolver.Construct(service.Implementation, service.Parameters, singleton: false);
                    break;
            }

            foreach (var message in local) errors.Add((message, service.Location));
        }

        foreach (var handler in handlers.GroupBy(h => h.Type).Select(g => g.First()).OrderBy(h => h.Type, StringComparer.Ordinal))
        {
            local.Clear();
            string body;
            if (!handler.HasConstructor || handler.IsAbstract)
            {
                local.Add($"The handler class {handler.Type} needs an accessible constructor (and must not be abstract).");
                body = "default!";
            }
            else body = new Resolver(services, slots, env, local).Construct(handler.Type, handler.Parameters, singleton: false);

            foreach (var message in local) errors.Add((message, handler.Location));
            sb.AppendLine($"    internal static {handler.Type} Create_{HandlerGenerator.Mangle(handler.Type)}(global::Cloudflare.Workers.WorkerContext context) =>");
            sb.AppendLine(local.Count == 0 ? $"        {body};" : "        throw new global::System.InvalidOperationException(\"The handler could not be constructed: see the CFW0010 build error.\");");
        }

        sb.AppendLine("    private static void Reset()");
        sb.AppendLine("    {");
        foreach (var line in resetLines) sb.AppendLine(line);
        sb.AppendLine("    }");
        sb.AppendLine("}");
        foreach (var (message, location) in errors) context.ReportDiagnostic(Diagnostic.Create(Descriptors.Services, location?.ToLocation(), message));
        context.AddSource("ServiceFactory.g.cs", sb.ToString());
    }
}
