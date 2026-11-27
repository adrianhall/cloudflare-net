using Microsoft.CodeAnalysis.Diagnostics;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

/// <summary>AT-CFW0013 (US-DO-05): the delegate of TransactionSync must be synchronous.</summary>
[Trait("Suite", "AT-CFW0013")]
public class TransactionAnalyzerTests
{
    private static async Task<string[]> Analyze(string body)
    {
        var compilation = GeneratorHarness.Compile($$"""
            using System;
            using System.Threading.Tasks;
            using Cloudflare.Workers.DurableObjects;
            public class C
            {
                private static Task<int> TaskMethod() => Task.FromResult(1);
                private static ValueTask<int> ValueTaskMethod() => ValueTask.FromResult(1);
                private static int SyncMethod() => 1;
                public void M(DurableObjectStorage storage)
                {
                    {{body}}
                }
            }
            """);
        var compile = compilation.GetDiagnostics().Where(d => d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error).Select(d => d.ToString()).ToArray();
        Assert.Empty(compile);
        var analyzers = compilation.WithAnalyzers([new TransactionAnalyzer()]);
        var diagnostics = await analyzers.GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return diagnostics.Select(d => d.Id + ":" + d.Severity).ToArray();
    }

    [Theory]
    [InlineData("storage.TransactionSync(async () => { await Task.Delay(1); return 1; });")]
    [InlineData("storage.TransactionSync(async () => 1);")]
    [InlineData("storage.TransactionSync(() => Task.FromResult(1));")]
    [InlineData("storage.TransactionSync(TaskMethod);")]
    [InlineData("storage.TransactionSync(ValueTaskMethod);")]
    [InlineData("storage.TransactionSync(() => ValueTask.CompletedTask);")]
    [InlineData("storage.TransactionSync(() => Task.Delay(1).ConfigureAwait(false));")]
    [InlineData("storage.TransactionSync<Task>(() => Task.CompletedTask);")]
    public async Task An_async_lambda_a_task_returning_method_or_any_awaitable_is_an_error(string call)
    {
        Assert.Equal(["CFW0013:Error"], await Analyze(call));
    }

    [Theory]
    [InlineData("storage.TransactionSync(() => 1);")]
    [InlineData("storage.TransactionSync(SyncMethod);")]
    [InlineData("storage.TransactionSync(() => { storage.Sql.Exec(\"SELECT 1\"); return \"x\"; });")]
    [InlineData("storage.TransactionSync(() => new int[] { 1 });")]
    [InlineData("storage.TransactionSync(() => { _ = Task.Run(() => 1); return 2; });")]
    public async Task A_synchronous_delegate_is_accepted(string call)
    {
        Assert.Empty(await Analyze(call));
    }

    [Fact]
    public async Task Another_method_with_the_same_name_is_not_checked()
    {
        var compilation = GeneratorHarness.Compile("""
            using System;
            using System.Threading.Tasks;
            public class Other { public T TransactionSync<T>(Func<T> body) => body(); }
            public class C { public void M(Other o) { o.TransactionSync(() => Task.FromResult(1)); } }
            """);
        var diagnostics = await compilation.WithAnalyzers([new TransactionAnalyzer()]).GetAnalyzerDiagnosticsAsync();
        Assert.Empty(diagnostics);
    }
}
