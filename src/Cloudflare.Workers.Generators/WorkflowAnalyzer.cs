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
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class WorkflowAnalyzer : DiagnosticAnalyzer
{
    private const string StepType = "Cloudflare.Workers.Workflows.WorkflowStep";
    private static readonly string[] StepMethods = ["DoAsync", "SleepAsync", "SleepUntilAsync", "WaitForEventAsync"];

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.NonDeterministic, Descriptors.StepName];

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
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.NonDeterministic, operation.Syntax.GetLocation(), $"{what} gives a different answer when the workflow is run again after an eviction; wrap it in step.DoAsync so its result is stored."));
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
                return null;
            case IObjectCreationOperation creation:
                return creation.Type?.ToDisplayString() == "System.Random" ? "new Random()" : null;
            case IInvocationOperation invocation:
                var method = invocation.TargetMethod;
                var type = method.ContainingType.ToDisplayString();
                if (type == "System.Guid" && method.Name == "NewGuid") return "Guid.NewGuid()";
                if (type == "System.Threading.Tasks.Task" && method.Name == "Delay") return "Task.Delay";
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
