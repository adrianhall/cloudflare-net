using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.Generators;

internal sealed record RowColumn(string Property, string Column, string Reader, string Cast, bool Nullable);

internal sealed record RowSpec(
    string Keyword,
    string Name,
    string FullName,
    string? Namespace,
    bool UsesConstructor,
    EquatableArray<RowColumn> Columns,
    EquatableArray<DiagnosticSpec> Diagnostics);

/// <summary>
/// Generates <c>IRowMapper&lt;T&gt;</c> for <c>[D1Row]</c> types (spec §7.4): reads columns through <c>D1RowReader</c>, no reflection. A record or class with
/// a constructor whose parameters match its properties is built through the constructor; otherwise through its settable properties.
/// Supported types: long, int, double, string, bool, byte[], DateTimeOffset, Guid, nullable variants, enums (as integers); decimal maps from REAL with the
/// info diagnostic CFW0017.
/// </summary>
[Generator]
internal sealed class D1RowGenerator : IIncrementalGenerator
{
    public void Initialize(IncrementalGeneratorInitializationContext context)
    {
        var rows = context.SyntaxProvider
            .ForAttributeWithMetadataName("Cloudflare.Workers.D1.D1RowAttribute", static (node, _) => node is TypeDeclarationSyntax, static (ctx, ct) => Extract(ctx, ct))
            .WithTrackingName("D1Rows");
        context.RegisterSourceOutput(rows, static (spc, row) => Emit(spc, row));
    }

    private static RowSpec Extract(GeneratorAttributeSyntaxContext ctx, CancellationToken ct)
    {
        _ = ct;
        var type = (INamedTypeSymbol)ctx.TargetSymbol;
        var syntax = (TypeDeclarationSyntax)ctx.TargetNode;
        var location = LocationInfo.From(type.Locations.FirstOrDefault());
        var diagnostics = new List<DiagnosticSpec>();
        var keyword = syntax switch
        {
            RecordDeclarationSyntax r when r.ClassOrStructKeyword.Text == "struct" => "record struct",
            RecordDeclarationSyntax => "record",
            _ when syntax.Keyword.Text == "struct" => "struct",
            _ => "class",
        };

        if (!syntax.Modifiers.Any(m => m.Text == "partial") || type.DeclaredAccessibility != Accessibility.Public || type.IsGenericType || type.ContainingType is not null)
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.NotPartialPublic.Id, $"The [D1Row] type '{type.Name}' must be partial, public, non-generic and not nested.", location));
        }

        var properties = type.GetMembers().OfType<IPropertySymbol>().Where(p => !p.IsStatic && !p.IsIndexer && p.DeclaredAccessibility == Accessibility.Public && p.GetMethod is not null && p.Name != "EqualityContract").ToList();

        // Constructor strategy: a constructor whose parameter names match properties (primary constructor of a record, for example).
        var ctor = type.InstanceConstructors
            .Where(c => c.DeclaredAccessibility == Accessibility.Public && c.Parameters.Length > 0 && !(type.IsRecord && c.Parameters.Length == 1 && SymbolEqualityComparer.Default.Equals(c.Parameters[0].Type, type)))
            .OrderByDescending(c => c.Parameters.Length)
            .FirstOrDefault(c => c.Parameters.All(p => properties.Any(pr => string.Equals(pr.Name, p.Name, StringComparison.OrdinalIgnoreCase))));

        var columns = new List<RowColumn>();
        IEnumerable<(IPropertySymbol Property, IParameterSymbol? Parameter)> members = ctor is not null
            ? ctor.Parameters.Select(p => (properties.First(pr => string.Equals(pr.Name, p.Name, StringComparison.OrdinalIgnoreCase)), (IParameterSymbol?)p))
            : properties.Where(p => p.SetMethod is not null).Select(p => (p, (IParameterSymbol?)null));
        foreach (var (property, parameter) in members)
        {
            var column = ColumnName(property) ?? (parameter is null ? null : ColumnName(parameter)) ?? Names.Snake(property.Name);
            var t = property.Type;
            var nullableValue = t is INamedTypeSymbol { OriginalDefinition.SpecialType: SpecialType.System_Nullable_T } nt;
            var inner = nullableValue ? ((INamedTypeSymbol)t).TypeArguments[0] : t;
            var nullable = nullableValue || t.NullableAnnotation == NullableAnnotation.Annotated;
            var display = inner.WithNullableAnnotation(NullableAnnotation.None).ToDisplayString();
            var suffix = nullable ? "OrNull" : string.Empty;
            string? reader = null;
            var cast = string.Empty;
            switch (display)
            {
                case "long": reader = "GetInt64"; break;
                case "int": reader = "GetInt32"; break;
                case "double": reader = "GetDouble"; break;
                case "string": reader = "GetString"; break;
                case "bool": reader = "GetBoolean"; break;
                case "byte[]": reader = "GetBytes"; break;
                case "System.DateTimeOffset": reader = "GetDateTimeOffset"; break;
                case "System.Guid": reader = "GetGuid"; break;
                case "decimal":
                    reader = "GetDouble";
                    cast = "(decimal)";
                    diagnostics.Add(new DiagnosticSpec(Descriptors.DecimalColumn.Id, $"Property '{property.Name}' is decimal; D1 has no decimal type, so it is read from a REAL column (a double). Prefer integer cents ('long {property.Name}Cents').", LocationInfo.From(property.Locations.FirstOrDefault())));
                    break;
                default:
                    if (inner.TypeKind == TypeKind.Enum)
                    {
                        reader = "GetInt32";
                        cast = "(" + inner.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat) + ")";
                    }

                    break;
            }

            if (reader is null)
            {
                diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"Property '{property.Name}' of [D1Row] type '{type.Name}' has unsupported type '{display}' (supported: long, int, double, string, bool, byte[], DateTimeOffset, Guid, enums, nullable variants).", LocationInfo.From(property.Locations.FirstOrDefault())));
                continue;
            }

            if (cast.Length > 0 && nullable) cast = string.Empty; // casts of nullable enum/decimal are applied by the emitter below
            columns.Add(new RowColumn(property.Name, column, reader + suffix, cast, nullable));
        }

        if (ctor is null && !type.InstanceConstructors.Any(c => c.Parameters.Length == 0 && c.DeclaredAccessibility == Accessibility.Public))
        {
            diagnostics.Add(new DiagnosticSpec(Descriptors.CannotBind.Id, $"The [D1Row] type '{type.Name}' needs a public constructor whose parameters match its properties, or a public parameterless constructor.", location));
        }

        return new RowSpec(
            keyword,
            type.Name,
            type.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat),
            type.ContainingNamespace.IsGlobalNamespace ? null : type.ContainingNamespace.ToDisplayString(),
            ctor is not null,
            new EquatableArray<RowColumn>(columns.ToArray()),
            new EquatableArray<DiagnosticSpec>(diagnostics.ToArray()));
    }

    private static string? ColumnName(ISymbol symbol)
    {
        foreach (var a in symbol.GetAttributes())
        {
            if (a.AttributeClass?.ToDisplayString() == "Cloudflare.Workers.D1.ColumnAttribute" && a.ConstructorArguments.Length > 0) return a.ConstructorArguments[0].Value as string;
        }

        return null;
    }

    private static void Emit(SourceProductionContext context, RowSpec row)
    {
        var failed = false;
        foreach (var d in row.Diagnostics)
        {
            HandlerGenerator.Report(context.ReportDiagnostic, d);
            if (d.Id != Descriptors.DecimalColumn.Id) failed = true;
        }

        if (failed) return;
        var sb = new StringBuilder();
        sb.AppendLine("// <auto-generated/>");
        sb.AppendLine("#nullable enable");
        sb.AppendLine("#pragma warning disable");
        if (row.Namespace is not null) sb.AppendLine($"namespace {row.Namespace}").AppendLine("{");
        sb.AppendLine($"partial {row.Keyword} {row.Name} : global::Cloudflare.Workers.D1.IRowMapper<{row.FullName}>");
        sb.AppendLine("{");
        sb.AppendLine($"    public static {row.FullName} Map(ref global::Cloudflare.Workers.D1.D1RowReader reader) =>");
        string Read(RowColumn c) => $"{c.Cast}reader.{c.Reader}({HandlerGenerator.Lit(c.Column)})";
        if (row.UsesConstructor)
        {
            sb.AppendLine($"        new {row.FullName}({string.Join(", ", row.Columns.Select(Read))});");
        }
        else
        {
            sb.AppendLine($"        new {row.FullName}");
            sb.AppendLine("        {");
            foreach (var c in row.Columns) sb.AppendLine($"            {c.Property} = {Read(c)},");
            sb.AppendLine("        };");
        }

        sb.AppendLine("}");
        if (row.Namespace is not null) sb.AppendLine("}");
        context.AddSource($"D1Row.{HandlerGenerator.Mangle(row.FullName)}.g.cs", sb.ToString());
    }
}
