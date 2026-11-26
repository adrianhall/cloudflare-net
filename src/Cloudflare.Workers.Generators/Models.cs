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
}

internal enum ConstructorKind
{
    None,
    Parameterless,
    WithContext,
    Static,
    Invalid,
}

/// <summary>A source location that can be compared and cached.</summary>
internal sealed record LocationInfo(string FilePath, TextSpan Span, LinePositionSpan LineSpan)
{
    public static LocationInfo? From(Location? location) =>
        location is null || location.SourceTree is null ? null : new LocationInfo(location.SourceTree.FilePath, location.SourceSpan, location.GetLineSpan().Span);

    public Location ToLocation() => Location.Create(FilePath, Span, LineSpan);
}

internal sealed record DiagnosticSpec(string Id, string Argument, LocationInfo? Location);

internal sealed record RouteSpec(string Method, string Template, EquatableArray<SegmentSpec> Segments);

internal sealed record ParameterSpec(ParameterKind Kind, string Name, string TypeKey, bool IsNullable);

internal sealed record HandlerSpec(
    string TypeName,
    string MethodName,
    string HandlerName,
    bool IsStatic,
    ConstructorKind Constructor,
    ReturnKind Return,
    EquatableArray<RouteSpec> Routes,
    EquatableArray<ParameterSpec> Parameters,
    EquatableArray<DiagnosticSpec> Diagnostics)
{
    public bool IsAsync => Return is ReturnKind.Task or ReturnKind.TaskResponse or ReturnKind.ValueTask or ReturnKind.ValueTaskResponse;

    public bool HasErrors => Diagnostics.Length > 0;
}
