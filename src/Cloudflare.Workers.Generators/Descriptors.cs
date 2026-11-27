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

    public static readonly DiagnosticDescriptor NotPartialPublic = new(
        "CFW0003",
        "[WorkerEnv] and [D1Row] types must be partial, public, non-generic and not nested",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor JsonType = new(
        "CFW0006",
        "Type used in JSON is not in a JsonSerializerContext, or a reflection overload is used",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor Env = new(
        "CFW0009",
        "Env binding name invalid or duplicate, or [WorkerEnv] declared more than once",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor Services = new(
        "CFW0010",
        "Unresolvable or unsupported service registration",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DecimalColumn = new(
        "CFW0017",
        "decimal property in a [D1Row] type",
        "{0}",
        Category,
        DiagnosticSeverity.Info,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor Cron = new(
        "CFW0004",
        "6-field (NCRONTAB) cron or invalid 5-field expression",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DoRpc = new(
        "CFW0011",
        "Unsupported type in a Durable Object RPC signature, or a reserved RPC method name",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor NonDeterministic = new(
        "CFW0002",
        "Non-deterministic code in a workflow outside a step",
        "{0}",
        Category,
        DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StepName = new(
        "CFW0005",
        "A workflow step name must be a compile-time constant and unique in the workflow",
        "{0}",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor AsyncTransaction = new(
        "CFW0013",
        "TransactionSync needs a synchronous delegate",
        "The delegate passed to TransactionSync returns '{0}': an async lambda, a method returning a task or an awaitable result cannot run inside a synchronous transaction; make the body synchronous",
        Category,
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);
}
