# Worker projects and the Worker-only rules

A **Worker project** is the project that uses `Cloudflare.Workers.Sdk` (`<Project Sdk="Cloudflare.Workers.Sdk">`). The SDK sets `CloudflareWorkerProject=true` and makes it visible to the compiler (`build_property.CloudflareWorkerProject`), and the analyzers of `Cloudflare.Workers` read it.

| Reported | Rules |
| --- | --- |
| Only where `CloudflareWorkerProject` is `true` | the reflection-`JsonSerializer` part of CFW0006, CFW0007, CFW0008, CFW0014, CFW0015, CFW0016, CFW0018: they describe code that runs in the Worker (one thread, no reflection or dynamic code, source-generated JSON, no secrets in source, no static state, no `HttpClient`) |
| Everywhere | the uncovered-type error of CFW0006 (SDK APIs: handlers, Durable Object RPC, workflow payloads, queue bodies), CFW0001 to CFW0004, CFW0009 to CFW0013, CFW0017, and the workflow determinism rules CFW0002, CFW0005, CFW0019, CFW0020 |

A **test project** gets none of the Worker-only rules, which is what you want: test code may block, use reflection-based JSON and contain test data.

A **class library** that holds Worker code (handlers, Durable Objects, workflows) and is referenced by the Worker does not get them either, unless it opts in. It then gets the information CFW0021 once, naming the property:

```xml
<PropertyGroup>
  <CloudflareWorkerProject>true</CloudflareWorkerProject>
</PropertyGroup>
```

The property reaches the analyzers through a `CompilerVisibleProperty` that `Cloudflare.Workers` ships in its `build` and `buildTransitive` folders, so a library that references the package can set it without the SDK.
