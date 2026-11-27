using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Operations;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// The determinism rules of workflows (spec §7.6, §9.4). <c>RunAsync</c> is run again from the start after an eviction while steps return their stored results, so
/// code outside the steps must give the same answers every time.
/// CFW0002 (warning): <c>DateTime.Now/UtcNow/Today</c>, <c>DateTimeOffset.Now/UtcNow</c>, <c>Guid.NewGuid</c>, <c>Random</c>, <c>Task.Delay</c>, <c>IFetch</c>/<c>Fetch</c> calls
/// and D1, KV and R2 calls in a workflow's <c>RunAsync</c> outside the body of <c>step.DoAsync</c>.
/// CFW0005 (error): a step name that is not a compile-time constant (or <c>StepName.For(constant, value)</c>), the same constant name twice in one <c>RunAsync</c>, or a constant name
/// inside a loop (it would repeat on every iteration).
/// CFW0019 (warning): a <c>step.*</c> call whose task is dropped (an expression statement or a discard): the step may not have finished when the run goes on, and its failure is lost.
/// CFW0020 (warning): the body of a <c>step.DoAsync</c> assigns a local, a parameter or a field of the enclosing run: the body is skipped after a replay (its result is stored), so the
/// change is lost, and the code after the step sees a different state the second time.
/// CFW0002 carries a <c>fix</c> property (<c>value</c> or <c>task</c>) when the expression can be wrapped in a step by the code fix.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class WorkflowAnalyzer : DiagnosticAnalyzer
{
    private const string StepType = "Cloudflare.Workers.Workflows.WorkflowStep";
    private static readonly string[] StepMethods = ["DoAsync", "SleepAsync", "SleepUntilAsync", "WaitForEventAsync"];

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.NonDeterministic, Descriptors.StepName, Descriptors.UnawaitedStep, Descriptors.MutatedCapture];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.RegisterOperationBlockStartAction(Start);
    }

    private static void Start(OperationBlockStartAnalysisContext context)
    {
        if (context.OwningSymbol is not IMethodSymbol { Name: "RunAsync", IsOverride: true } method || !DerivesFromWorkflow(method.ContainingType)) return;
        var names = new HashSet<string>(System.StringComparer.Ordinal);
        context.RegisterOperationAction(c => CheckStepName(c, names), OperationKind.Invocation);
        context.RegisterOperationAction(CheckDeterminism, OperationKind.Invocation, OperationKind.PropertyReference, OperationKind.ObjectCreation);
        context.RegisterOperationAction(CheckUnawaited, OperationKind.Invocation);
        context.RegisterOperationBlockEndAction(CheckStoredNeverUsed);
        context.RegisterOperationAction(CheckMutation, OperationKind.SimpleAssignment, OperationKind.CompoundAssignment, OperationKind.CoalesceAssignment, OperationKind.Increment, OperationKind.Decrement);
    }

    private static bool DerivesFromWorkflow(INamedTypeSymbol? type)
    {
        for (var b = type?.BaseType; b is not null; b = b.BaseType)
        {
            if (b.IsGenericType && b.OriginalDefinition.ToDisplayString() == "Cloudflare.Workers.Workflows.Workflow<TIn, TOut>") return true;
        }

        return false;
    }

    private static bool IsStepCall(IInvocationOperation invocation, string? only = null) =>
        invocation.TargetMethod.ContainingType.ToDisplayString() == StepType && (only is null ? StepMethods.Contains(invocation.TargetMethod.Name) : invocation.TargetMethod.Name == only);

    /// <summary>Whether the operation sits in the body (a lambda) of a <c>step.DoAsync</c> call: that code runs once, its result is stored.</summary>
    private static bool InsideStepBody(IOperation operation)
    {
        for (var o = operation.Parent; o is not null; o = o.Parent)
        {
            if (o is IAnonymousFunctionOperation or ILocalFunctionOperation)
            {
                for (var p = o.Parent; p is not null; p = p.Parent)
                {
                    if (p is IInvocationOperation invocation) return IsStepCall(invocation, "DoAsync");
                    if (p is not (IDelegateCreationOperation or IArgumentOperation or IConversionOperation)) break;
                }
            }
        }

        return false;
    }

    private static void CheckStepName(OperationAnalysisContext context, HashSet<string> names)
    {
        var invocation = (IInvocationOperation)context.Operation;
        if (!IsStepCall(invocation)) return;
        var arg = invocation.Arguments.FirstOrDefault(a => a.Parameter?.Name == "name");
        if (arg is null) return;
        var value = arg.Value;
        while (value is IConversionOperation conversion) value = conversion.Operand;
        var location = arg.Syntax.GetLocation();
        if (value.ConstantValue is { HasValue: true, Value: string constant })
        {
            if (InsideLoop(invocation))
            {
                context.ReportDiagnostic(Diagnostic.Create(Descriptors.StepName, location, $"The step name \"{constant}\" is a constant inside a loop, so every iteration uses the same name; use StepName.For(\"{constant}\", i) with a value that is the same on every replay."));
            }
            else if (!names.Add(constant))
            {
                context.ReportDiagnostic(Diagnostic.Create(Descriptors.StepName, location, $"The step name \"{constant}\" is used more than once in this workflow; the platform stores a step's result under its name."));
            }

            return;
        }

        if (value is IInvocationOperation { TargetMethod: { Name: "For", ContainingType: { } owner } } forName && owner.ToDisplayString() == "Cloudflare.Workers.Workflows.StepName")
        {
            var baseArg = forName.Arguments.FirstOrDefault()?.Value;
            if (baseArg?.ConstantValue is { HasValue: true, Value: string }) return;
            context.ReportDiagnostic(Diagnostic.Create(Descriptors.StepName, location, "StepName.For needs a compile-time constant as its first argument."));
            return;
        }

        context.ReportDiagnostic(Diagnostic.Create(Descriptors.StepName, location, "A step name must be a compile-time constant (or StepName.For with a constant base): the platform stores a step's result under its name, so the name must be the same on every replay."));
    }

    private static bool InsideLoop(IOperation operation)
    {
        for (var o = operation.Parent; o is not null; o = o.Parent)
        {
            if (o is ILoopOperation) return true;
            if (o is IAnonymousFunctionOperation or ILocalFunctionOperation) return false;
        }

        return false;
    }

    private static void CheckDeterminism(OperationAnalysisContext context)
    {
        var operation = context.Operation;
        var what = Describe(operation);
        if (what is null || InsideStepBody(operation)) return;
        var properties = FixProperties(operation);
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.NonDeterministic, operation.Syntax.GetLocation(), properties, $"{what} gives a different answer when the workflow is run again after an eviction; wrap it in step.DoAsync so its result is stored."));
    }

    /// <summary>The code fix wraps a value of a type the step can store (a primitive, a string, a Guid, a date) as <c>value</c>, and an awaited call of such a task as <c>task</c>.</summary>
    private static ImmutableDictionary<string, string?>? FixProperties(IOperation operation)
    {
        var type = operation.Type;
        if (IsStorable(type)) return ImmutableDictionary<string, string?>.Empty.Add("fix", "value");
        if (type is INamedTypeSymbol { IsGenericType: true } task && task.OriginalDefinition.ToDisplayString() == "System.Threading.Tasks.Task<TResult>" && IsStorable(task.TypeArguments[0]) && operation.Parent is IAwaitOperation)
        {
            return ImmutableDictionary<string, string?>.Empty.Add("fix", "task");
        }

        return null;
    }

    private static bool IsStorable(ITypeSymbol? type) =>
        type is not null && (type.SpecialType is SpecialType.System_Boolean or SpecialType.System_Byte or SpecialType.System_Int16 or SpecialType.System_Int32 or SpecialType.System_Int64 or SpecialType.System_Single or SpecialType.System_Double or SpecialType.System_String or SpecialType.System_DateTime
            || type.ToDisplayString() is "System.Guid" or "System.DateTimeOffset");

    private static void CheckUnawaited(OperationAnalysisContext context)
    {
        var invocation = (IInvocationOperation)context.Operation;
        if (!IsStepCall(invocation) || InsideStepBody(invocation)) return;
        var parent = invocation.Parent;
        // step.DoAsync(...).ConfigureAwait(false) is still the task of the step: look through it.
        while (parent is IInvocationOperation { TargetMethod.Name: "ConfigureAwait" } configure) parent = configure.Parent;
        var dropped = parent is IExpressionStatementOperation || parent is ISimpleAssignmentOperation { Target: IDiscardOperation };
        if (!dropped) return;
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.UnawaitedStep, invocation.Syntax.GetLocation(), $"The task of step.{invocation.TargetMethod.Name} is not awaited: the run goes on before the step has finished, and a failure of the step is lost. Await it, return it, or collect it for Task.WhenAll."));
    }

    /// <summary>A task stored in a local that nothing reads again is as good as dropped (CFW0019).</summary>
    private static void CheckStoredNeverUsed(OperationBlockAnalysisContext context)
    {
        var stored = new Dictionary<ILocalSymbol, IInvocationOperation>(SymbolEqualityComparer.Default);
        var read = new HashSet<ILocalSymbol>(SymbolEqualityComparer.Default);
        foreach (var block in context.OperationBlocks)
        {
            foreach (var operation in block.DescendantsAndSelf())
            {
                switch (operation)
                {
                    case IVariableDeclaratorOperation { Initializer.Value: var value } declarator when Unwrap(value) is IInvocationOperation call && IsStepCall(call) && !InsideStepBody(call):
                        stored[declarator.Symbol] = call;
                        break;
                    case ILocalReferenceOperation reference when reference.Parent is not (ISimpleAssignmentOperation { Target: ILocalReferenceOperation }):
                        read.Add(reference.Local);
                        break;
                }
            }
        }

        foreach (var pair in stored)
        {
            if (read.Contains(pair.Key)) continue;
            context.ReportDiagnostic(Diagnostic.Create(Descriptors.UnawaitedStep, pair.Value.Syntax.GetLocation(), $"The task of step.{pair.Value.TargetMethod.Name} is stored in '{pair.Key.Name}', which is never awaited or read: the run goes on before the step has finished, and a failure of the step is lost."));
        }
    }

    private static IOperation Unwrap(IOperation operation)
    {
        while (true)
        {
            switch (operation)
            {
                case IConversionOperation conversion: operation = conversion.Operand; break;
                case IInvocationOperation { TargetMethod.Name: "ConfigureAwait", Instance: { } instance }: operation = instance; break;
                default: return operation;
            }
        }
    }

    private static void CheckMutation(OperationAnalysisContext context)
    {
        var operation = context.Operation;
        var body = StepBody(operation);
        if (body is null) return;
        var target = operation switch
        {
            IAssignmentOperation assignment => assignment.Target,
            IIncrementOrDecrementOperation increment => increment.Target,
            _ => null,
        };
        var name = target switch
        {
            ILocalReferenceOperation { Local: var local } when !DeclaredInside(local, body) => $"the local '{local.Name}'",
            IParameterReferenceOperation { Parameter: var parameter } when !DeclaredInside(parameter, body) => $"the parameter '{parameter.Name}'",
            IFieldReferenceOperation { Field: { IsConst: false } field, Instance: IInstanceReferenceOperation or null } when !DeclaredInside(field, body) => $"the field '{field.Name}'",
            IPropertyReferenceOperation { Property: var property, Instance: IInstanceReferenceOperation or null } => $"the property '{property.Name}'",
            IPropertyReferenceOperation { Property: var property, Instance: { } instance } when CapturedRoot(instance, body) is { } root => $"the property '{property.Name}' of the captured '{root}'",
            IFieldReferenceOperation { Field: { IsConst: false } field, Instance: { } instance } when CapturedRoot(instance, body) is { } root => $"the field '{field.Name}' of the captured '{root}'",
            _ => null,
        };
        if (name is null) return;
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.MutatedCapture, operation.Syntax.GetLocation(), $"The step body changes {name} of the enclosing run. After a replay the body is skipped (its result is stored), so the change is lost; return the value from the step instead and assign it after the await."));
    }

    /// <summary>The name of the captured local or parameter (declared outside the step body) at the root of a member-access chain, or null.</summary>
    private static string? CapturedRoot(IOperation instance, IOperation body)
    {
        while (true)
        {
            switch (instance)
            {
                case ILocalReferenceOperation { Local: var local }: return DeclaredInside(local, body) ? null : local.Name;
                case IParameterReferenceOperation { Parameter: var parameter }: return DeclaredInside(parameter, body) ? null : parameter.Name;
                case IPropertyReferenceOperation { Instance: { } inner }: instance = inner; break;
                case IFieldReferenceOperation { Instance: { } inner }: instance = inner; break;
                case IConversionOperation conversion: instance = conversion.Operand; break;
                default: return null;
            }
        }
    }

    private static bool DeclaredInside(ISymbol symbol, IOperation body) =>
        symbol.DeclaringSyntaxReferences.Any(r => r.SyntaxTree == body.Syntax.SyntaxTree && body.Syntax.Span.Contains(r.Span));

    /// <summary>The lambda or local function that is the body of the enclosing <c>step.DoAsync</c>, or null.</summary>
    private static IOperation? StepBody(IOperation operation)
    {
        for (var o = operation.Parent; o is not null; o = o.Parent)
        {
            if (o is IAnonymousFunctionOperation or ILocalFunctionOperation)
            {
                for (var p = o.Parent; p is not null; p = p.Parent)
                {
                    if (p is IInvocationOperation invocation) return IsStepCall(invocation, "DoAsync") ? o : null;
                    if (p is not (IDelegateCreationOperation or IArgumentOperation or IConversionOperation)) break;
                }

                return null;
            }
        }

        return null;
    }

    private static string? Describe(IOperation operation)
    {
        switch (operation)
        {
            case IPropertyReferenceOperation { Property: var p }:
                var owner = p.ContainingType.ToDisplayString();
                if (owner == "System.DateTime" && p.Name is "Now" or "UtcNow" or "Today") return "DateTime." + p.Name;
                if (owner == "System.DateTimeOffset" && p.Name is "Now" or "UtcNow") return "DateTimeOffset." + p.Name;
                if (owner == "System.Random" && p.Name == "Shared") return "Random.Shared";
                if (p.Name == "Task" && p.ContainingType.OriginalDefinition.ToDisplayString() is "System.Threading.Tasks.TaskCompletionSource" or "System.Threading.Tasks.TaskCompletionSource<TResult>") return "Waiting on a TaskCompletionSource (another request completes it)";
                return null;
            case IObjectCreationOperation creation:
                return creation.Type?.ToDisplayString() == "System.Random" ? "new Random()" : null;
            case IInvocationOperation invocation:
                var method = invocation.TargetMethod;
                var type = method.ContainingType.ToDisplayString();
                if (type == "System.Guid" && method.Name == "NewGuid") return "Guid.NewGuid()";
                if (type == "System.Threading.Tasks.Task" && method.Name == "Delay") return "Task.Delay";
                if (method.ContainingType.OriginalDefinition.ToDisplayString() == "System.Threading.Channels.ChannelReader<T>" && method.Name is "ReadAsync" or "WaitToReadAsync" or "ReadAllAsync") return "Waiting on a ChannelReader (another request writes to it)";
                if (type == "System.Random") return invocation.Instance is IPropertyReferenceOperation ? null : "Random." + method.Name; // Random.Shared.Next() is reported once, at Random.Shared
                if (type is "Cloudflare.Workers.Http.IFetch" or "Cloudflare.Workers.Http.Fetch" && method.Name == "FetchAsync") return "FetchAsync";
                var io = method.ReturnType.ToDisplayString().StartsWith("System.Threading.Tasks.", System.StringComparison.Ordinal);
                if (io && type.StartsWith("Cloudflare.Workers.D1.", System.StringComparison.Ordinal)) return "A D1 call";
                if (io && type is "Cloudflare.Workers.Bindings.KvNamespace") return "A KV call";
                if (io && type is "Cloudflare.Workers.Bindings.R2Bucket") return "An R2 call";
                return null;
            default:
                return null;
        }
    }
}
