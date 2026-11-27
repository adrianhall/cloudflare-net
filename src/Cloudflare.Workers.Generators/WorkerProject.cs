using System;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// Whether the project being compiled is a Worker project. <c>Cloudflare.Workers.Sdk</c> sets <c>CloudflareWorkerProject=true</c> and makes it compiler-visible
/// (<c>build_property.CloudflareWorkerProject</c>); a test project or a class library that only references the runtime has no such property. The rules that only make sense for code
/// that runs in the Worker (single thread, no reflection, source-generated JSON, no secrets in source, no static state) are reported only in a Worker project; the determinism
/// rules of workflows and the rules driven by the SDK attributes are reported wherever that code is compiled (docs/dev/analyzers-status.md).
/// </summary>
internal static class WorkerProject
{
    /// <summary>The name of the compiler-visible property.</summary>
    internal const string Property = "build_property.CloudflareWorkerProject";

    /// <summary>Reads the property from the global analyzer options.</summary>
    /// <param name="options">The global options (<c>AnalyzerConfigOptionsProvider.GlobalOptions</c>).</param>
    /// <returns>True for a Worker project.</returns>
    internal static bool IsWorker(AnalyzerConfigOptions options) => options.TryGetValue(Property, out var value) && string.Equals(value, "true", StringComparison.OrdinalIgnoreCase);
}
