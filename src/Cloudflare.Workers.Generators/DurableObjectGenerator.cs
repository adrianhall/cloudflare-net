using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record RpcParam(string Name, string Type, bool Primitive, string? Default);

internal sealed record RpcMethod(string Name, string JsName, int Id, bool IsAsync, string ReturnType, bool ReturnPrimitive, EquatableArray<RpcParam> Params);

internal sealed record DoSpec(
    string FullName,
    string Name,
    string? RenamedFrom,
    EquatableArray<RpcMethod> Methods,
    bool HasFetch,
    bool HasAlarm,
    EquatableArray<CtorParam> Constructor,
    bool HasConstructor,
    EquatableArray<DiagnosticSpec> Diagnostics);

/// <summary>
/// Generates, for <c>[DurableObject]</c> classes (spec §7.5): the dispatcher the host calls (<c>IObjectDispatcher</c>: construction, RPC by method id with JSON arguments),
/// one extension method per RPC method on <c>DurableObjectStub&lt;T&gt;</c> (instance members always win, so the stub itself stays generic), and the manifest entries.
/// Primitive argument and result types go through <c>RpcJson</c>; every other type needs a <c>JsonSerializerContext</c> (<c>CFW0006</c>). Unsupported types and reserved
/// names are <c>CFW0011</c>.
/// </summary>
[Generator]
internal sealed class DurableObjectGenerator : IIncrementalGenerator
{
    internal const string AttributeName = "Cloudflare.Workers.DurableObjects.DurableObjectAttribute";
    private static readonly string[] Reserved = ["Id", "FetchAsync", "ToString", "Equals", "GetHashCode", "GetType"];
    private static readonly HashSet<string> Primitives = new(StringComparer.Ordinal) { "string", "bool", "int", "long", "short", "byte", "double", "float", "decimal", "System.Guid", "System.DateTimeOffset" };

    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var objects = context.SyntaxProvider
            .ForAttributeWithMetadataName(AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, ct) => Extract(ctx, ct))
            .WithTrackingName("DurableObjects")
            .Collect();
        var env = context.SyntaxProvider
            .ForAttributeWithMetadataName(EnvGenerator.AttributeName, static (node, _) => node is ClassDeclarationSyntax, static (ctx, _) => ((INamedTypeSymbol)ctx.TargetSymbol).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat))
            .Collect();
        context.RegisterSourceOutput(objects.Combine(env), static (spc, input) => Emit(spc, input.Left, input.Right));
    }

    /// <summary>The valid classes in a stable order; the type id of the host is the index.</summary>
    internal static List<DoSpec> Ordered(ImmutableArray<DoSpec> specs) => specs.Where(s => s.Diagnostics.Length == 0).OrderBy(s => s.FullName, StringComparer.Ordinal).ToList();

    // ---------------------------------------------------------------- extraction

    internal static DoSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        _ = ct;
        var type = (INamedTypeSymbol)ctx.TargetSymbol;
        var syntax = (ClassDeclarationSyntax)ctx.TargetNode;
        var location = LocationInfo.From(type.Locations.FirstOrDefault());
        var diagnostics = new List<DiagnosticSpec>();
        var fullName = type.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);

        if (!syntax.Modifiers.Any(m => m.Text == "partial") || type.DeclaredAccessibility != Accessibility.Public || type.IsGenericType || type.ContainingType is not null)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.NotPartialPublic.Id, $"The [DurableObject] class '{type.Name}' must be partial, public, non-generic and not nested.", location));
        }

        var derives = false;
        for (var b = type.BaseType; b is not null; b = b.BaseType)
        {
            if (b.ToDisplayString() == "Cloudflare.Workers.DurableObjects.DurableObject") derives = true;
        }

        if (!derives) diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [DurableObject] class '{type.Name}' must derive from DurableObject.", location));

        string? renamedFrom = null;
        foreach (var a in ctx.Attributes)
        {
            foreach (var named in a.NamedArguments)
            {
                if (named.Key == "RenamedFrom") renamedFrom = named.Value.Value as string;
            }
        }

        var hasFetch = false;
        var hasAlarm = false;
        var methods = new List<RpcMethod>();
        var candidates = type.GetMembers().OfType<IMethodSymbol>().Where(m => m.MethodKind == MethodKind.Ordinary && m.DeclaredAccessibility == Accessibility.Public && !m.IsStatic).ToList();
        foreach (var m in candidates)
        {
            if (m.IsOverride)
            {
                hasFetch |= m.Name == "FetchAsync";
                hasAlarm |= m.Name == "AlarmAsync";
            }
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in candidates.Where(m => !m.IsOverride && !m.GetAttributes().Any(a => a.AttributeClass?.ToDisplayString() == "Cloudflare.Workers.DurableObjects.NotRpcAttribute")).OrderBy(m => m.Name, StringComparer.Ordinal).ThenBy(m => m.Parameters.Length))
        {
            var mLocation = LocationInfo.From(m.Locations.FirstOrDefault());
            void Bad(string text) => diagnostics.Add(new DiagnosticSpec(Descriptors.DoRpc.Id, $"RPC method '{type.Name}.{m.Name}': {text}", mLocation));
            if (Array.IndexOf(Reserved, m.Name) >= 0)
            {
                Bad($"the name '{m.Name}' is reserved by the generated stub; rename it or mark it [NotRpc].");
                continue;
            }

            if (m.IsGenericMethod)
            {
                Bad("generic methods cannot be RPC methods; mark it [NotRpc].");
                continue;
            }

            if (!seen.Add(m.Name))
            {
                Bad("RPC methods cannot be overloaded (the JavaScript name would collide); rename it or mark it [NotRpc].");
                continue;
            }

            var ok = true;
            var parameters = new List<RpcParam>();
            foreach (var p in m.Parameters)
            {
                if (p.RefKind != RefKind.None)
                {
                    Bad($"parameter '{p.Name}' is ref, out or in; RPC arguments cross as JSON.");
                    ok = false;
                    continue;
                }

                var problem = Unsupported(p.Type);
                if (problem is not null)
                {
                    Bad($"parameter '{p.Name}' has type {p.Type.ToDisplayString()}, which {problem}.");
                    ok = false;
                    continue;
                }

                parameters.Add(new RpcParam(p.Name, TypeName(p.Type), IsPrimitive(p.Type), p.HasExplicitDefaultValue ? DefaultLiteral(p) : null));
            }

            var (isAsync, returnType, returnPrimitive, returnProblem) = Return(m.ReturnType);
            if (returnProblem is not null)
            {
                Bad($"the return type {m.ReturnType.ToDisplayString()} {returnProblem}.");
                ok = false;
            }

            if (ok) methods.Add(new RpcMethod(m.Name, JsName(m), methods.Count + 1, isAsync, returnType, returnPrimitive, new EquatableArray<RpcParam>(parameters.ToArray())));
        }

        var (ctorParams, hasCtor) = ProgramGenerator.Constructor(type);
        return new DoSpec(fullName, type.Name, renamedFrom, new EquatableArray<RpcMethod>(methods.ToArray()), hasFetch, hasAlarm, ctorParams, hasCtor, new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()));
    }

    private static string JsName(IMethodSymbol m)
    {
        foreach (var a in m.GetAttributes())
        {
            if (a.AttributeClass?.ToDisplayString() == "Cloudflare.Workers.DurableObjects.RpcNameAttribute" && a.ConstructorArguments.Length > 0 && a.ConstructorArguments[0].Value is string name) return name;
        }

        return m.Name.Length == 0 ? m.Name : char.ToLowerInvariant(m.Name[0]) + m.Name.Substring(1);
    }

    private static string TypeName(ITypeSymbol type) => type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);

    private static bool IsPrimitive(ITypeSymbol type)
    {
        var t = type is INamedTypeSymbol { OriginalDefinition.SpecialType: SpecialType.System_Nullable_T } n ? n.TypeArguments[0] : type;
        return Primitives.Contains(t.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString());
    }

    private static string? Unsupported(ITypeSymbol type)
    {
        if (type.TypeKind == TypeKind.Delegate) return "is a delegate; delegates cannot cross as JSON";
        if (type.TypeKind == TypeKind.Pointer || type.TypeKind == TypeKind.FunctionPointer) return "is a pointer";
        if (type.TypeKind == TypeKind.TypeParameter) return "is a type parameter";
        var display = type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
        if (display is "System.IO.Stream" or "System.Threading.CancellationToken" or "Cloudflare.Workers.WorkerContext" or "System.Threading.Tasks.Task" or "System.Threading.Tasks.ValueTask") return "cannot cross as JSON";
        for (var b = type.BaseType; b is not null; b = b.BaseType)
        {
            if (b.ToDisplayString() == "System.IO.Stream") return "is a Stream, which cannot cross as JSON";
        }

        return null;
    }

    private static (bool IsAsync, string ReturnType, bool Primitive, string? Problem) Return(ITypeSymbol type)
    {
        var display = type.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
        if (display == "void") return (false, string.Empty, false, null);
        if (display is "System.Threading.Tasks.Task" or "System.Threading.Tasks.ValueTask") return (true, string.Empty, false, null);
        var isAsync = false;
        var value = type;
        if (type is INamedTypeSymbol { IsGenericType: true } named && named.OriginalDefinition.ToDisplayString() is "System.Threading.Tasks.Task<TResult>" or "System.Threading.Tasks.ValueTask<TResult>")
        {
            isAsync = true;
            value = named.TypeArguments[0];
        }

        var problem = Unsupported(value);
        return (isAsync, TypeName(value), IsPrimitive(value), problem);
    }

    private static string? DefaultLiteral(IParameterSymbol p)
    {
        var v = p.ExplicitDefaultValue;
        if (v is null) return "default";
        return v switch
        {
            string s => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"",
            bool b => b ? "true" : "false",
            char c => "'" + c + "'",
            IFormattable f when p.Type.TypeKind != TypeKind.Enum => f.ToString(null, CultureInfo.InvariantCulture) + (v is long ? "L" : v is float ? "f" : v is decimal ? "m" : v is double d && d == Math.Floor(d) ? ".0" : string.Empty),
            _ => null,
        };
    }

    // ---------------------------------------------------------------- emission

    private static void Emit(SourceProductionContext context, ImmutableArray<DoSpec> specs, ImmutableArray<string> envs)
    {
        foreach (var spec in specs.OrderBy(s => s.FullName, StringComparer.Ordinal))
        {
            foreach (var d in spec.Diagnostics) HandlerGenerator.Report(context.ReportDiagnostic, d);
        }

        var objects = Ordered(specs);
        var simple = objects.GroupBy(o => o.Name).FirstOrDefault(g => g.Count() > 1);
        if (simple is not null) context.ReportDiagnostic(Diagnostic.Create(Descriptors.CannotBind, null, $"Two [DurableObject] classes are named '{simple.Key}'; the exported JavaScript class name is the simple name, so they must differ."));
        if (objects.Count == 0) return;
        var env = envs.Length == 1 ? envs[0] : null;
        var errors = new List<string>();

        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        sb.AppendLine("namespace Cloudflare.Workers.Generated;");
        sb.AppendLine();
        sb.AppendLine("internal static class DurableObjectRegistration");
        sb.AppendLine("{");
        sb.AppendLine("    [global::System.Runtime.CompilerServices.ModuleInitializer]");
        sb.AppendLine("    internal static void Register() => global::Cloudflare.Workers.Internal.Entry.RegisterObjects(new ObjectDispatcher());");
        sb.AppendLine("}");
        sb.AppendLine();
        sb.AppendLine("internal sealed class ObjectDispatcher : global::Cloudflare.Workers.DurableObjects.IObjectDispatcher");
        sb.AppendLine("{");
        sb.AppendLine("    public int FindObjectType(string fullName) => fullName switch");
        sb.AppendLine("    {");
        for (var i = 0; i < objects.Count; i++) sb.AppendLine($"        {HandlerGenerator.Lit(objects[i].FullName.Replace("global::", string.Empty))} => {i},");
        sb.AppendLine("        _ => -1,");
        sb.AppendLine("    };");
        sb.AppendLine();
        sb.AppendLine("    public global::Cloudflare.Workers.DurableObjects.DurableObject CreateObject(int typeId, global::Cloudflare.Workers.DurableObjects.DurableObjectState state, global::Cloudflare.Workers.WorkerEnv env) => typeId switch");
        sb.AppendLine("    {");
        for (var i = 0; i < objects.Count; i++) sb.AppendLine($"        {i} => {Construct(objects[i], env, errors)},");
        sb.AppendLine("        _ => throw new global::System.InvalidOperationException(\"No Durable Object type \" + typeId + \".\"),");
        sb.AppendLine("    };");
        sb.AppendLine();
        sb.AppendLine("    public bool IsRpcAsync(global::Cloudflare.Workers.DurableObjects.DurableObject obj, int methodId)");
        sb.AppendLine("    {");
        sb.AppendLine("        switch (obj)");
        sb.AppendLine("        {");
        foreach (var o in objects) sb.AppendLine($"            case {o.FullName}: return methodId switch {{ {string.Join(" ", o.Methods.Where(m => m.IsAsync).Select(m => $"{m.Id} => true,"))} _ => false }};");
        sb.AppendLine("            default: return false;");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        sb.AppendLine();
        sb.AppendLine("    public string InvokeRpc(global::Cloudflare.Workers.DurableObjects.DurableObject obj, int methodId, string argsJson)");
        sb.AppendLine("    {");
        sb.AppendLine("        switch (obj)");
        sb.AppendLine("        {");
        foreach (var o in objects) sb.AppendLine($"            case {o.FullName} o: return {HandlerGenerator.Mangle(o.FullName)}_Invoke(o, methodId, argsJson);");
        sb.AppendLine("            default: throw new global::System.InvalidOperationException(\"Unknown Durable Object \" + obj.GetType() + \".\");");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        sb.AppendLine();
        sb.AppendLine("    public global::System.Threading.Tasks.Task<string> InvokeRpcAsync(global::Cloudflare.Workers.DurableObjects.DurableObject obj, int methodId, string argsJson)");
        sb.AppendLine("    {");
        sb.AppendLine("        switch (obj)");
        sb.AppendLine("        {");
        foreach (var o in objects) sb.AppendLine($"            case {o.FullName} o: return {HandlerGenerator.Mangle(o.FullName)}_InvokeAsync(o, methodId, argsJson);");
        sb.AppendLine("            default: throw new global::System.InvalidOperationException(\"Unknown Durable Object \" + obj.GetType() + \".\");");
        sb.AppendLine("        }");
        sb.AppendLine("    }");
        foreach (var o in objects) EmitObject(sb, o);
        if (objects.Any(o => o.Methods.Any(m => m.Params.Any(p => !p.Primitive) || (m.ReturnType.Length > 0 && !m.ReturnPrimitive))))
        {
            sb.AppendLine();
            sb.AppendLine("    private static T ArgJson<T>(global::System.Text.Json.JsonElement a, int index, T fallback) =>");
            sb.AppendLine("        a.ValueKind == global::System.Text.Json.JsonValueKind.Array && a.GetArrayLength() > index");
            sb.AppendLine("            ? (a[index].ValueKind == global::System.Text.Json.JsonValueKind.Null ? default! : global::System.Text.Json.JsonSerializer.Deserialize(a[index], global::Cloudflare.Workers.Generated.WorkerJsonExtensions.Info<T>())!)");
            sb.AppendLine("            : fallback;");
            sb.AppendLine();
            sb.AppendLine("    private static string WriteJson<T>(T value) => value is null ? \"null\" : global::System.Text.Json.JsonSerializer.Serialize(value, global::Cloudflare.Workers.Generated.WorkerJsonExtensions.Info<T>());");
        }

        sb.AppendLine("}");
        sb.AppendLine();
        foreach (var o in objects) EmitExtensions(sb, o);
        foreach (var message in errors) context.ReportDiagnostic(Diagnostic.Create(Descriptors.Services, null, message));
        context.AddSource("DurableObjects.g.cs", sb.ToString());
    }

    private static string Construct(DoSpec o, string? env, List<string> errors)
    {
        if (!o.HasConstructor)
        {
            errors.Add($"The Durable Object {o.Name} needs an accessible constructor.");
            return "default!";
        }

        var args = new List<string>();
        foreach (var p in o.Constructor)
        {
            if (p.Type == "global::Cloudflare.Workers.DurableObjects.DurableObjectState") args.Add("state");
            else if (env is not null && p.Type == env) args.Add($"({env})env");
            else if (p.LoggerArgument is not null) args.Add($"new global::Cloudflare.Workers.Logging.Logger<{p.LoggerArgument}>(null)");
            else if (p.Type == "global::Cloudflare.Workers.Logging.ILogger") args.Add($"new global::Cloudflare.Workers.Logging.Logger({HandlerGenerator.Lit(o.FullName.Replace("global::", string.Empty))}, null)");
            else if (p.Type is "global::Cloudflare.Workers.Http.IFetch" or "global::Cloudflare.Workers.Http.Fetch") args.Add("global::Cloudflare.Workers.Http.Fetch.Default");
            else if (p.Type == "global::System.TimeProvider") args.Add("global::Cloudflare.Workers.ServiceDefaults.TimeProvider");
            else
            {
                errors.Add($"Cannot resolve the constructor parameter of type {p.Type} of the Durable Object {o.Name}: a Durable Object constructor takes DurableObjectState, the Env class, ILogger<T>, IFetch and TimeProvider.");
                args.Add("default!");
            }
        }

        return $"new {o.FullName}({string.Join(", ", args)})";
    }

    private static string ReadArg(RpcParam p, int index) => p.Primitive
        ? $"global::Cloudflare.Workers.DurableObjects.RpcJson.Arg<{p.Type}>(a, {index}, {p.Default ?? "default!"})"
        : $"ArgJson<{p.Type}>(a, {index}, {p.Default ?? "default!"})";

    private static string WriteValue(string type, bool primitive, string expr) => primitive
        ? $"global::Cloudflare.Workers.DurableObjects.RpcJson.Write<{type}>({expr})"
        : $"WriteJson<{type}>({expr})";

    private static void EmitObject(StringBuilder sb, DoSpec o)
    {
        var name = HandlerGenerator.Mangle(o.FullName);
        foreach (var isAsync in new[] { false, true })
        {
            sb.AppendLine();
            sb.AppendLine(isAsync
                ? $"    private static async global::System.Threading.Tasks.Task<string> {name}_InvokeAsync({o.FullName} o, int id, string argsJson)"
                : $"    private static string {name}_Invoke({o.FullName} o, int id, string argsJson)");
            sb.AppendLine("    {");
            sb.AppendLine("        using var document = global::System.Text.Json.JsonDocument.Parse(argsJson);");
            sb.AppendLine("        var a = document.RootElement;");
            sb.AppendLine("        switch (id)");
            sb.AppendLine("        {");
            foreach (var m in o.Methods.Where(m => m.IsAsync == isAsync))
            {
                var call = $"o.{m.Name}({string.Join(", ", m.Params.Select((p, i) => ReadArg(p, i)))})";
                sb.AppendLine($"            case {m.Id}:");
                if (m.ReturnType.Length == 0)
                {
                    sb.AppendLine($"                {(isAsync ? "await " : string.Empty)}{call};");
                    sb.AppendLine("                return \"null\";");
                }
                else
                {
                    sb.AppendLine($"                return {WriteValue(m.ReturnType, m.ReturnPrimitive, "(" + (isAsync ? "await " : string.Empty) + call + ")")};");
                }
            }

            sb.AppendLine($"            default: throw new global::System.InvalidOperationException(\"{o.Name} has no {(isAsync ? "asynchronous" : "synchronous")} RPC method \" + id + \".\");");
            sb.AppendLine("        }");
            sb.AppendLine("    }");
        }
    }

    private static void EmitExtensions(StringBuilder sb, DoSpec o)
    {
        sb.AppendLine($"/// <summary>RPC methods of <see cref=\"{o.FullName.Replace("global::", string.Empty)}\"/> as calls on its stub.</summary>");
        sb.AppendLine($"public static class {o.Name}RpcExtensions");
        sb.AppendLine("{");
        foreach (var m in o.Methods)
        {
            var ret = m.ReturnType.Length == 0 ? "global::System.Threading.Tasks.ValueTask" : $"global::System.Threading.Tasks.ValueTask<{m.ReturnType}>";
            var parameters = string.Join(", ", m.Params.Select(p => $"{p.Type} {p.Name}" + (p.Default is not null ? $" = {p.Default}" : string.Empty)));
            sb.AppendLine($"    /// <summary>Calls <c>{o.Name}.{m.Name}</c> on the object.</summary>");
            sb.AppendLine($"    public static async {ret} {m.Name}(this global::Cloudflare.Workers.DurableObjects.DurableObjectStub<{o.FullName}> stub{(parameters.Length > 0 ? ", " + parameters : string.Empty)})");
            sb.AppendLine("    {");
            var args = m.Params.Length == 0 ? "\"[]\"" : "\"[\" + " + string.Join(" + \",\" + ", m.Params.Select(p => p.Primitive ? $"global::Cloudflare.Workers.DurableObjects.RpcJson.Write<{p.Type}>({p.Name})" : $"global::System.Text.Json.JsonSerializer.Serialize({p.Name}, global::Cloudflare.Workers.Generated.WorkerJsonExtensions.Info<{p.Type}>())")) + " + \"]\"";
            sb.AppendLine($"        var json = await stub.InvokeAsync({m.Id}, {args}).ConfigureAwait(false);");
            if (m.ReturnType.Length > 0)
            {
                sb.AppendLine(m.ReturnPrimitive
                    ? $"        using var document = global::System.Text.Json.JsonDocument.Parse(\"[\" + json + \"]\");\n        return global::Cloudflare.Workers.DurableObjects.RpcJson.Arg<{m.ReturnType}>(document.RootElement, 0, default!);"
                    : $"        return global::System.Text.Json.JsonSerializer.Deserialize(json, global::Cloudflare.Workers.Generated.WorkerJsonExtensions.Info<{m.ReturnType}>())!;");
            }

            sb.AppendLine("    }");
            sb.AppendLine();
        }

        sb.AppendLine("}");
        sb.AppendLine();
    }
}
