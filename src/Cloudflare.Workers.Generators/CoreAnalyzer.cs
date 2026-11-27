using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Operations;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// The core analyzers of spec §9.4 that look at ordinary code (US-GEN-02): CFW0007 (a blocking wait on a Task), CFW0008 (trim-unsafe reflection and dynamic code),
/// CFW0014 (mutable static state), CFW0015 (a possible secret literal) and CFW0016 (<c>HttpClient</c> and threading APIs, unsupported in single-threaded browser-wasm).
/// Generated code is not analysed.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class CoreAnalyzer : DiagnosticAnalyzer
{
    // Names that hold a secret: ApiKey, SecretKey, PrivateKey, AccessKey, SigningKey, credentials, and anything ending in Token, Password, Passwd, Pwd or Secret. A bare Key, CacheKey,
    // PrimaryKey, PartitionKey, SortKey or IdempotencyKey is not a secret name.
    private static readonly Regex SecretName = new(@"(api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|credentials?|(secret|token|passw(or)?d|pwd)s?$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly HashSet<string> MutableCollections = new(StringComparer.Ordinal)
    {
        "System.Collections.Generic.List<T>", "System.Collections.Generic.Dictionary<TKey, TValue>", "System.Collections.Generic.HashSet<T>", "System.Collections.Generic.Queue<T>",
        "System.Collections.Generic.Stack<T>", "System.Collections.Generic.SortedDictionary<TKey, TValue>", "System.Collections.Generic.SortedSet<T>", "System.Collections.Generic.LinkedList<T>",
        "System.Collections.Concurrent.ConcurrentDictionary<TKey, TValue>", "System.Collections.Concurrent.ConcurrentQueue<T>", "System.Collections.Concurrent.ConcurrentBag<T>", "System.Collections.Concurrent.ConcurrentStack<T>",
        "System.Text.StringBuilder",
    };

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.BlockingWait, Descriptors.TrimUnsafe, Descriptors.MutableStatic, Descriptors.SecretLiteral, Descriptors.UnsupportedApi];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        // CFW0007, 0008, 0014, 0015 and 0016 describe code that runs in the Worker: only a Worker project gets them (WorkerProject).
        context.RegisterCompilationStartAction(start =>
        {
            if (!WorkerProject.IsWorker(start.Options.AnalyzerConfigOptionsProvider.GlobalOptions)) return;
            start.RegisterOperationAction(CheckOperation, OperationKind.Invocation, OperationKind.PropertyReference, OperationKind.ObjectCreation);
            start.RegisterSymbolAction(CheckStatic, SymbolKind.Field, SymbolKind.Property);
            start.RegisterSyntaxNodeAction(CheckLiteral, SyntaxKind.StringLiteralExpression);
        });
    }

    // ---------------------------------------------------------------- CFW0007, CFW0008, CFW0016

    private static void CheckOperation(OperationAnalysisContext context)
    {
        var operation = context.Operation;
        switch (operation)
        {
            case IPropertyReferenceOperation { Property: { Name: "Result" } p } result when IsTask(p.ContainingType) && !AlreadyAwaited(result.Instance, operation):
                Report(context, Descriptors.BlockingWait, operation, "'.Result' blocks the single-threaded runtime while the task completes, which can only happen on that same thread: it deadlocks. Use 'await'.");
                break;
            case IInvocationOperation invocation:
                CheckInvocation(context, invocation);
                break;
            case IObjectCreationOperation creation:
                CheckCreation(context, creation);
                break;
        }
    }

    private static void CheckInvocation(OperationAnalysisContext context, IInvocationOperation invocation)
    {
        var method = invocation.TargetMethod;
        var type = method.ContainingType;
        var typeName = type.ToDisplayString();
        if (IsTask(type) && method.Name is "Wait" or "WaitAll" or "WaitAny")
        {
            if (method.Name == "Wait" && AlreadyAwaited(invocation.Instance, invocation)) return;
            Report(context, Descriptors.BlockingWait, invocation, $"'{type.Name}.{method.Name}' blocks the single-threaded runtime and deadlocks. Use 'await'.");
        }
        else if (method.Name == "GetResult" && type.Name.Contains("Awaiter", StringComparison.Ordinal))
        {
            if (invocation.Instance is IInvocationOperation { TargetMethod.Name: "GetAwaiter" } getAwaiter && AlreadyAwaited(getAwaiter.Instance, invocation)) return;
            Report(context, Descriptors.BlockingWait, invocation, "'GetAwaiter().GetResult()' blocks the single-threaded runtime and deadlocks. Use 'await'.");
        }
        else if (typeName == "System.Threading.Thread" && method.Name == "Sleep")
        {
            Report(context, Descriptors.BlockingWait, invocation, "'Thread.Sleep' blocks the single-threaded runtime (and every other request on it). Use 'await Task.Delay(...)'.");
        }
        else if (typeName == "System.Type" && method.Name == "GetType" && method.IsStatic)
        {
            Report(context, Descriptors.TrimUnsafe, invocation, "'Type.GetType(string)' needs reflection metadata the trimmer removes. Reference the type directly.");
        }
        else if (typeName == "System.Activator" && method.Name == "CreateInstance")
        {
            Report(context, Descriptors.TrimUnsafe, invocation, "'Activator.CreateInstance' needs reflection metadata the trimmer removes. Construct the type directly or use a factory.");
        }
        else if (method.Name == "Compile" && (typeName.StartsWith("System.Linq.Expressions.", StringComparison.Ordinal)))
        {
            Report(context, Descriptors.TrimUnsafe, invocation, "Compiling an expression tree needs dynamic code, which the browser-wasm runtime does not have.");
        }
        else if (typeName.StartsWith("System.Reflection.Emit", StringComparison.Ordinal))
        {
            Report(context, Descriptors.TrimUnsafe, invocation, "'System.Reflection.Emit' needs dynamic code, which the browser-wasm runtime does not have.");
        }
        else if (typeName.StartsWith("System.Net.Http.", StringComparison.Ordinal) && !method.IsStatic)
        {
            Report(context, Descriptors.UnsupportedApi, invocation, $"'{type.Name}' (System.Net.Http) is not supported in browser-wasm single-thread; use IFetch (Cloudflare.Workers.Http) instead.");
        }
        else if (typeName == "System.Threading.ThreadPool" || typeName == "System.Threading.Tasks.Parallel" || (typeName == "System.Threading.Thread" && method.Name is "Start" or "Join"))
        {
            Report(context, Descriptors.UnsupportedApi, invocation, $"'{type.Name}.{method.Name}' needs threads, which browser-wasm single-thread does not have; use async code on the one thread.");
        }
    }

    private static void CheckCreation(OperationAnalysisContext context, IObjectCreationOperation creation)
    {
        var typeName = creation.Type?.ToDisplayString() ?? string.Empty;
        if (typeName.StartsWith("System.Net.Http.", StringComparison.Ordinal))
        {
            Report(context, Descriptors.UnsupportedApi, creation, $"'{creation.Type!.Name}' (System.Net.Http) is not supported in browser-wasm single-thread; use IFetch (Cloudflare.Workers.Http) instead.");
        }
        else if (typeName == "System.Threading.Thread")
        {
            Report(context, Descriptors.UnsupportedApi, creation, "'new Thread' needs threads, which browser-wasm single-thread does not have; use async code on the one thread.");
        }
        else if (typeName.StartsWith("System.Reflection.Emit", StringComparison.Ordinal))
        {
            Report(context, Descriptors.TrimUnsafe, creation, "'System.Reflection.Emit' needs dynamic code, which the browser-wasm runtime does not have.");
        }
    }

    /// <summary>
    /// Whether the task in <paramref name="task"/> (a local or parameter) was awaited earlier in the same method, by <c>await t</c> or as an argument of an awaited
    /// <c>Task.WhenAll</c> / <c>Task.WhenAny</c>: reading its <c>.Result</c> then does not block (the task is complete). Anything else stays an error.
    /// </summary>
    private static bool AlreadyAwaited(IOperation? task, IOperation use)
    {
        while (task is IConversionOperation conversion) task = conversion.Operand;
        ISymbol? symbol = task switch { ILocalReferenceOperation l => l.Local, IParameterReferenceOperation p => p.Parameter, _ => null };
        if (symbol is null) return false;
        var root = use;
        while (root.Parent is not null) root = root.Parent;
        foreach (var candidate in root.DescendantsAndSelf())
        {
            if (candidate.Syntax.SpanStart >= use.Syntax.SpanStart) continue;
            if (candidate is IAwaitOperation await)
            {
                var awaited = await.Operation;
                while (true)
                {
                    if (awaited is IConversionOperation c) awaited = c.Operand;
                    else if (awaited is IInvocationOperation { TargetMethod.Name: "ConfigureAwait", Instance: { } configured }) awaited = configured;
                    else break;
                }

                if (Refers(awaited, symbol)) return true;
                if (awaited is IInvocationOperation { TargetMethod: { Name: "WhenAll" or "WhenAny", ContainingType: { } owner } } when_ && owner.ToDisplayString() == "System.Threading.Tasks.Task"
                    && when_.Descendants().Any(d => Refers(d, symbol))) return true;
            }
        }

        return false;
    }

    private static bool Refers(IOperation operation, ISymbol symbol) =>
        operation is ILocalReferenceOperation l ? SymbolEqualityComparer.Default.Equals(l.Local, symbol) : operation is IParameterReferenceOperation p && SymbolEqualityComparer.Default.Equals(p.Parameter, symbol);

    private static bool IsTask(INamedTypeSymbol? type) =>
        type is not null && type.OriginalDefinition.ToDisplayString() is "System.Threading.Tasks.Task" or "System.Threading.Tasks.Task<TResult>" or "System.Threading.Tasks.ValueTask" or "System.Threading.Tasks.ValueTask<TResult>";

    private static void Report(OperationAnalysisContext context, DiagnosticDescriptor descriptor, IOperation operation, string message) =>
        context.ReportDiagnostic(Diagnostic.Create(descriptor, operation.Syntax.GetLocation(), message));

    // ---------------------------------------------------------------- CFW0014

    private static void CheckStatic(SymbolAnalysisContext context)
    {
        var symbol = context.Symbol;
        if (!symbol.IsStatic || symbol.IsImplicitlyDeclared || symbol.ContainingType.TypeKind != TypeKind.Class && symbol.ContainingType.TypeKind != TypeKind.Struct) return;
        // [ThreadStatic] is not an exemption: the runtime has one thread, so thread-static state is shared by every request of the isolate like a plain static.
        switch (symbol)
        {
            case IFieldSymbol { IsConst: false, AssociatedSymbol: null } field:
                if (!field.IsReadOnly) Report(context, field, $"The static field '{field.Name}' is state that lives for the whole isolate and is shared by every request and every Durable Object it serves. Keep per-request and per-object state in the object, in storage or in a service.");
                else if (MutableCollections.Contains(field.Type.OriginalDefinition.ToDisplayString())) Report(context, field, $"The static field '{field.Name}' holds a mutable {field.Type.Name}: it is shared by every request and every Durable Object of the isolate. Keep per-request and per-object state in the object, in storage or in a service.");
                break;
            case IPropertySymbol { SetMethod: not null } property when property.SetMethod.DeclaredAccessibility != Accessibility.Private:
                Report(context, property, $"The static property '{property.Name}' can be set: that state lives for the whole isolate and is shared by every request and every Durable Object it serves.");
                break;
        }
    }

    private static void Report(SymbolAnalysisContext context, ISymbol symbol, string message) =>
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.MutableStatic, symbol.Locations.FirstOrDefault(), message));

    // ---------------------------------------------------------------- CFW0015

    private static void CheckLiteral(SyntaxNodeAnalysisContext context)
    {
        var literal = (LiteralExpressionSyntax)context.Node;
        var text = literal.Token.ValueText;
        if (text.Length == 0) return;
        var (name, isVarDefault) = NameOf(literal);
        // A [Var(Default = ...)] value is deployed in plain text: the name rule applies to the decorated property, whatever the length of the default ("x" for AdminPassword is a finding).
        if (!isVarDefault && (text.Length < 8 || text.Any(char.IsWhiteSpace))) return;
        if (text.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || text.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
        var named = name is not null && SecretName.IsMatch(name);
        if (named || (text.Length >= 24 && !IsStructured(text) && LooksRandom(text)))
        {
            context.ReportDiagnostic(Diagnostic.Create(Descriptors.SecretLiteral, literal.GetLocation(), named
                ? (isVarDefault
                    ? $"The default of the [Var] property '{name}' is deployed in plain text, but the name says it is a secret. Declare it as a [Secret] binding and set its value with 'cf deploy --secrets-file' or 'cf workers secrets update'."
                    : $"'{name}' is assigned a string literal: a secret does not belong in source. Declare a [Secret] binding and set its value with 'cf deploy --secrets-file' or 'cf workers secrets update'.")
                : "This string literal looks like a secret (long and random): a secret does not belong in source. Declare a [Secret] binding and set its value with 'cf deploy --secrets-file' or 'cf workers secrets update'."));
        }
    }

    /// <summary>The name the literal is given: a variable, field or property, an assignment target, a named argument (<c>Default = …</c>) or an argument's parameter name.</summary>
    private static (string? Name, bool IsVarDefault) NameOf(LiteralExpressionSyntax literal)
    {
        for (SyntaxNode? node = literal.Parent; node is not null; node = node.Parent)
        {
            switch (node)
            {
                case EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax declarator }: return (declarator.Identifier.Text, false);
                case EqualsValueClauseSyntax { Parent: PropertyDeclarationSyntax property }: return (property.Identifier.Text, false);
                case ArrowExpressionClauseSyntax { Parent: PropertyDeclarationSyntax arrow }: return (arrow.Identifier.Text, false);
                case AssignmentExpressionSyntax { Left: IdentifierNameSyntax id }: return (id.Identifier.Text, false);
                case AssignmentExpressionSyntax { Left: MemberAccessExpressionSyntax member }: return (member.Name.Identifier.Text, false);
                case AttributeArgumentSyntax { NameEquals: { } nameEquals } argument:
                    // [Var(Default = "...")] on a property: the name is the property's, not "Default".
                    if (nameEquals.Name.Identifier.Text == "Default" && argument.Parent?.Parent is AttributeSyntax { Name: var attributeName } attribute
                        && attributeName.ToString() is "Var" or "VarAttribute" or "Cloudflare.Workers.Var" or "Cloudflare.Workers.VarAttribute"
                        && attribute.Parent?.Parent is PropertyDeclarationSyntax decorated)
                    {
                        return (decorated.Identifier.Text, true);
                    }

                    return (nameEquals.Name.Identifier.Text, false);
                case ArgumentSyntax { NameColon: { } colon }: return (colon.Name.Identifier.Text, false);
                case StatementSyntax or MemberDeclarationSyntax: return (null, false);
            }
        }

        return (null, false);
    }

    /// <summary>JSON, a template or a sentence is structured text, not a random secret: it contains braces, brackets, quotes, a colon or whitespace.</summary>
    private static bool IsStructured(string text) => text.Any(c => char.IsWhiteSpace(c) || c is '{' or '}' or '[' or ']' or '"' or ':');

    private static bool LooksRandom(string text)
    {
        var classes = (text.Any(char.IsLower) ? 1 : 0) + (text.Any(char.IsUpper) ? 1 : 0) + (text.Any(char.IsDigit) ? 1 : 0);
        if (classes < 2 || text.Contains('/') && text.Count(c => c == '/') > 2) return false;
        var entropy = text.GroupBy(c => c).Select(g => (double)g.Count() / text.Length).Sum(p => -p * Math.Log(p, 2));
        return entropy >= 4.0;
    }
}
