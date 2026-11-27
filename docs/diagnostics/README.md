# Diagnostics

One page per diagnostic of `Cloudflare.Workers` (the `helpLinkUri` of each descriptor is `docs/diagnostics/<ID>.md`).

- [CFW0001](CFW0001.md): A [CloudflareWorker] handler must have exactly one trigger parameter (Error)
- [CFW0002](CFW0002.md): Non-deterministic code in a workflow outside a step (Warning)
- [CFW0003](CFW0003.md): [DurableObject], [Workflow], [WorkerEnv] and [D1Row] types must be partial, public and not generic (Error)
- [CFW0004](CFW0004.md): 6-field (NCRONTAB) or invalid cron expression (Error)
- [CFW0005](CFW0005.md): A workflow step name must be a compile-time constant and unique (Error)
- [CFW0006](CFW0006.md): A type is not covered by a JsonSerializerContext (or a reflection JsonSerializer overload is used) (Error)
- [CFW0007](CFW0007.md): Blocking wait on a Task (Error)
- [CFW0008](CFW0008.md): Trim-unsafe reflection or dynamic code (Warning)
- [CFW0009](CFW0009.md): Env binding name invalid or duplicate, [WorkerEnv] declared twice, or a binding refers to an undefined type (Error)
- [CFW0010](CFW0010.md): Unresolvable or unsupported service registration or constructor (Error)
- [CFW0011](CFW0011.md): Unsupported type in a Durable Object RPC signature, or a reserved RPC method name (Error)
- [CFW0012](CFW0012.md): Ambiguous or conflicting HTTP routes (Error)
- [CFW0013](CFW0013.md): TransactionSync needs a synchronous delegate (Error)
- [CFW0014](CFW0014.md): Mutable static state (Info)
- [CFW0015](CFW0015.md): Possible secret literal in source (Warning)
- [CFW0016](CFW0016.md): HttpClient or threading APIs (Warning)
- [CFW0017](CFW0017.md): decimal property in a [D1Row] type (Info)
- [CFW0090](CFW0090.md): Handler cannot be bound (Error)
- [CFW0019](CFW0019.md): A workflow step is neither awaited nor returned (Warning)
- [CFW0020](CFW0020.md): A step body changes a variable of the enclosing workflow run (Warning)
