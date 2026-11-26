using System;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Text;

namespace Cloudflare.Workers.Generators;

internal enum ParameterKind
{
    Request,
    Context,
    Cancellation,
    RouteValue,
    Cron,
    QueueBatch,
    QueueMessage,
}

internal enum ReturnKind
{
    Invalid,
    Void,
    Response,
    Task,
    TaskResponse,
    ValueTask,
    ValueTaskResponse,
    Poco,
    TaskPoco,
    ValueTaskPoco,
}

/// <summary>A source location that can be compared and cached.</summary>
internal sealed record LocationInfo(string FilePath, TextSpan Span, LinePositionSpan LineSpan)
{
    public static LocationInfo? From(Location? location) =>
        location is null || location.SourceTree is null ? null : new LocationInfo(location.SourceTree.FilePath, location.SourceSpan, location.GetLineSpan().Span);

    public Location ToLocation() => Location.Create(FilePath, Span, LineSpan);
}

internal sealed record DiagnosticSpec(string Id, string Argument, LocationInfo? Location, string? FixedValue = null, string? FixTitle = null);

internal sealed record RouteSpec(string Method, string Template, EquatableArray<SegmentSpec> Segments);

internal sealed record ParameterSpec(ParameterKind Kind, string Name, string TypeKey, bool IsNullable);

internal sealed record QueueSpec(string Queue, int MaxBatchSize, int MaxBatchTimeoutSeconds, int MaxRetries, string? DeadLetterQueue);

internal sealed record HandlerSpec(
    string TypeName,
    string MethodName,
    string HandlerName,
    bool IsStatic,
    ReturnKind Return,
    EquatableArray<RouteSpec> Routes,
    EquatableArray<ParameterSpec> Parameters,
    EquatableArray<DiagnosticSpec> Diagnostics,
    string? CronSchedule,
    QueueSpec? Queue,
    string PocoType)
{
    public bool IsAsync => Return is ReturnKind.Task or ReturnKind.TaskResponse or ReturnKind.ValueTask or ReturnKind.ValueTaskResponse or ReturnKind.TaskPoco or ReturnKind.ValueTaskPoco;

    public bool HasErrors => Diagnostics.Length > 0;
}

/// <summary>A <c>UseMiddleware&lt;T&gt;</c> or <c>UseWhen&lt;T&gt;</c> call.</summary>
internal sealed record MiddlewareSpec(string Type, string File, int Position, bool Conditional, LocationInfo? Location, EquatableArray<CtorParam> Parameters, bool HasConstructor, bool IsAbstract);
