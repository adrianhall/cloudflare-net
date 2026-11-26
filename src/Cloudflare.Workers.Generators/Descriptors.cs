using Microsoft.CodeAnalysis;

namespace Cloudflare.Workers.Generators;

internal static class Descriptors
{
    private const string Category = "Cloudflare.Workers";

    public static readonly DiagnosticDescriptor MissingTrigger = new(
        "CFW0001",
        "A [CloudflareWorker] handler must have exactly one trigger parameter",
        "Handler '{0}' must have exactly one trigger parameter ([HttpRoute], [CronTrigger] or [QueueConsumer]); found {1}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor AmbiguousRoute = new(
        "CFW0012",
        "Ambiguous or conflicting HTTP routes",
        "Route '{0}' conflicts with another route of the same method and equal precedence: {1}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    // Binding problems that the spec's table does not name yet; the ID is generator-internal until the analyzers phase assigns one.
    public static readonly DiagnosticDescriptor CannotBind = new(
        "CFW0090",
        "Handler cannot be bound",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);
}
