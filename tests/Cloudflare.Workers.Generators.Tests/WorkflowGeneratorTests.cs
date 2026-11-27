using System;
using System.Threading.Tasks;
using System.Linq;
using Microsoft.CodeAnalysis.Diagnostics;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

[Trait("Suite", "GT-WF")]
public class WorkflowGeneratorTests
{
    private const string Source = """
        using System;
        using System.Threading.Tasks;
        using Cloudflare.Workers;
        using Cloudflare.Workers.Bindings;
        using Cloudflare.Workers.Workflows;
        using Cloudflare.Workers.Logging;
        using Cloudflare.Workers.Generated;

        namespace Demo;

        public sealed record OrderInput(string Id, int Cents);
        public sealed record OrderResult(string Receipt);

        [WorkerEnv]
        public partial class Env
        {
            [WorkflowBinding] public partial WorkflowBinding<OrderWorkflow, OrderInput, OrderResult> Orders { get; }
            [WorkflowBinding(Name = "COUNTING")] public partial WorkflowBinding<CountWorkflow, int, string> Counting { get; }
        }

        [Workflow]
        public partial class OrderWorkflow(Env env, ILogger<OrderWorkflow> logger) : Workflow<OrderInput, OrderResult>
        {
            public override async Task<OrderResult> RunAsync(WorkflowEvent<OrderInput> evt, WorkflowStep step)
            {
                var receipt = await step.DoAsync("charge", () => Task.FromResult(new OrderResult("r-" + evt.Payload.Id)));
                return receipt;
            }
        }

        [Workflow(Name = "counting-flow")]
        public partial class CountWorkflow : Workflow<int, string>
        {
            public override Task<string> RunAsync(WorkflowEvent<int> evt, WorkflowStep step) => Task.FromResult("n" + evt.Payload);
        }
        """;

    private static string Src => Source + Ctx.Context("Json", "Demo.OrderInput", "Demo.OrderResult");

    [Fact]
    public void The_dispatcher_registers_and_constructs_workflows_the_manifest_lists_them_and_the_output_compiles_clean()
    {
        var result = GeneratorHarness.Run(Src);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var text = GeneratorHarness.Generated(result, "Workflows.g.cs");
        Assert.Contains("Entry.RegisterWorkflows(new WorkflowDispatcher())", text);
        Assert.Contains("\"Demo.CountWorkflow\" => 0,", text);
        Assert.Contains("\"Demo.OrderWorkflow\" => 1,", text);
        Assert.Contains("1 => new global::Demo.OrderWorkflow((global::Demo.Env)env, new global::Cloudflare.Workers.Logging.Logger<global::Demo.OrderWorkflow>(null)),", text);
        var manifest = GeneratorHarness.Generated(result, "CloudflareManifest.g.cs");
        Assert.Contains("\"workflows\":[{\"class\":\"CountWorkflow\",\"typeId\":0,\"name\":\"counting-flow\",\"binding\":\"COUNTING\"},{\"class\":\"OrderWorkflow\",\"typeId\":1,\"name\":\"order-workflow\",\"binding\":\"ORDERS\"}]", manifest);
        Assert.Contains("{\"name\":\"ORDERS\",\"type\":\"workflow\",\"class\":\"OrderWorkflow\"}", manifest);
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
        GeneratorHarness.MatchSnapshot("Wf.workflows", text);
    }

    [Fact]
    public void The_json_registry_resolves_the_types_of_the_projects_contexts_for_step_results_and_payloads()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Src), "WorkerJson.g.cs");
        Assert.Contains("JsonInfoRegistry.Register(static type =>", text);
        Assert.Contains("if (type == typeof(global::Demo.OrderInput))", text);
    }

    [Theory]
    [InlineData("public class Plain : Workflow<int, int> { public override Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step) => Task.FromResult(1); }", "CFW0003")]
    [InlineData("public partial class Nope { }", "CFW0001")]
    public void A_workflow_class_must_be_partial_public_and_derive_from_Workflow(string cls, string id)
    {
        var result = GeneratorHarness.Run($$"""
            using System.Threading.Tasks;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            [Workflow]
            {{cls}}
            """);
        Assert.NotEmpty(GeneratorHarness.GeneratorErrorIds(result));
        _ = id;
    }

    [Fact]
    public void A_payload_or_output_type_that_no_context_covers_is_CFW0006_but_primitives_need_none()
    {
        var uncovered = GeneratorHarness.Run(Source); // no JsonSerializerContext at all
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(uncovered));
        var primitive = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            [Workflow]
            public partial class P : Workflow<string, int> { public override Task<int> RunAsync(WorkflowEvent<string> evt, WorkflowStep step) => Task.FromResult(1); }
            """);
        Assert.DoesNotContain("CFW0006", GeneratorHarness.GeneratorErrorIds(primitive));
    }

    [Fact]
    public void A_step_result_type_that_no_context_covers_is_CFW0006()
    {
        var result = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            public sealed record Receipt(string Id);
            [Workflow]
            public partial class P : Workflow<int, int>
            {
                public override async Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step)
                {
                    var r = await step.DoAsync("a", () => Task.FromResult(new Receipt("x")));
                    var n = await step.DoAsync("b", () => Task.FromResult(3));
                    return n;
                }
            }
            """);
        var errors = GeneratorHarness.DescribeErrors(result);
        Assert.Contains("Receipt", errors);
        Assert.Contains("CFW0006", errors);
    }

    [Fact]
    public void A_workflow_binding_of_a_class_that_is_not_a_workflow_is_an_env_error()
    {
        var result = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            public partial class NotMarked : Workflow<int, int> { public override Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step) => Task.FromResult(1); }
            [WorkerEnv]
            public partial class Env { [WorkflowBinding] public partial WorkflowBinding<NotMarked, int, int> Bad { get; } }
            """);
        Assert.Contains("not a [Workflow] class", GeneratorHarness.DescribeErrors(result));
    }
}

/// <summary>AT-CFW0002 and AT-CFW0005 (US-WF-07): the determinism analyzers.</summary>
[Trait("Suite", "AT-CFW0002")]
public class WorkflowAnalyzerTests
{
    private static async Task<string[]> Analyze(string body)
    {
        var compilation = GeneratorHarness.Compile($$"""
            using System;
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            using Cloudflare.Workers.Http;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            [Workflow]
            public partial class W(IFetch fetch) : Workflow<int, int>
            {
                public override async Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step)
                {
                    {{body}}
                    return 0;
                }
            }
            """);
        var diagnostics = await compilation.WithAnalyzers([new WorkflowAnalyzer()]).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return diagnostics.Select(d => d.Id + ":" + d.Severity).OrderBy(x => x, StringComparer.Ordinal).ToArray();
    }

    [Theory]
    [InlineData("var t = DateTime.UtcNow;")]
    [InlineData("var t = DateTime.Now;")]
    [InlineData("var t = DateTimeOffset.UtcNow;")]
    [InlineData("var g = Guid.NewGuid();")]
    [InlineData("var r = new Random();")]
    [InlineData("var r = Random.Shared.Next();")]
    [InlineData("await Task.Delay(10);")]
    [InlineData("var response = await fetch.FetchAsync(\"https://example.com\");")]
    [InlineData("var tcs = new TaskCompletionSource<int>(); await tcs.Task;")]
    [InlineData("var tcs = new System.Threading.Tasks.TaskCompletionSource(); await tcs.Task;")]
    [InlineData("var ch = System.Threading.Channels.Channel.CreateUnbounded<int>(); var x = await ch.Reader.ReadAsync();")]
    [InlineData("var ch = System.Threading.Channels.Channel.CreateUnbounded<int>(); await ch.Reader.WaitToReadAsync();")]
    public async Task CFW0002_flags_non_deterministic_calls_outside_a_step(string code)
    {
        Assert.Equal(["CFW0002:Warning"], await Analyze(code));
    }

    [Theory]
    [InlineData("var t = await step.DoAsync(\"a\", () => Task.FromResult(DateTime.UtcNow.Ticks));")]
    [InlineData("var g = await step.DoAsync(\"a\", async () => { await Task.Delay(1); return Guid.NewGuid().ToString(); });")]
    [InlineData("var r = await step.DoAsync(\"a\", () => Task.FromResult(new Random().Next()));")]
    [InlineData("var n = evt.Payload + 1;")]
    [InlineData("var ts = evt.Timestamp;")]
    [InlineData("var s = DateTime.UtcNow; // inside a step below\n var x = await step.DoAsync(\"a\", () => Task.FromResult(DateTime.UtcNow.Ticks));", "CFW0002:Warning")]
    public async Task Code_inside_a_step_body_and_deterministic_code_are_accepted(string code, string? expected = null)
    {
        Assert.Equal(expected is null ? [] : [expected], await Analyze(code));
    }

    [Theory]
    [InlineData("var name = \"x\" + evt.Payload; await step.SleepAsync(name, TimeSpan.FromSeconds(1));")]
    [InlineData("await step.DoAsync(evt.InstanceId, () => Task.FromResult(1));")]
    [InlineData("await step.SleepUntilAsync(Guid.Empty.ToString(), DateTimeOffset.MinValue);")]
    [InlineData("await step.WaitForEventAsync<int>(string.Empty + evt.Payload, \"t\");")]
    public async Task CFW0005_flags_a_step_name_that_is_not_a_constant(string code)
    {
        Assert.Contains("CFW0005:Error", await Analyze(code));
    }

    [Fact]
    public async Task CFW0005_flags_a_name_used_twice_and_a_constant_name_inside_a_loop()
    {
        Assert.Equal(["CFW0005:Error"], await Analyze("await step.DoAsync(\"same\", () => Task.FromResult(1)); await step.SleepAsync(\"same\", TimeSpan.Zero);"));
        Assert.Equal(["CFW0005:Error"], await Analyze("for (var i = 0; i < 3; i++) await step.DoAsync(\"loop\", () => Task.FromResult(i));"));
        Assert.Equal(["CFW0005:Error"], await Analyze("foreach (var x in new[] { 1, 2 }) await step.SleepAsync(\"wait\", TimeSpan.FromSeconds(x));"));
    }

    [Fact]
    public async Task StepName_For_with_a_constant_base_is_the_way_for_loops_and_distinct_constants_are_fine()
    {
        Assert.Empty(await Analyze("for (var i = 0; i < 3; i++) await step.DoAsync(StepName.For(\"loop\", i), () => Task.FromResult(i));"));
        Assert.Empty(await Analyze("await step.DoAsync(\"a\", () => Task.FromResult(1)); await step.DoAsync(\"b\", () => Task.FromResult(2)); await step.SleepAsync(\"c\", TimeSpan.Zero);"));
        Assert.Equal(["CFW0005:Error"], await Analyze("var b = \"x\" + evt.Payload; await step.DoAsync(StepName.For(b, 1), () => Task.FromResult(1));"));
    }
}

/// <summary>AT-CFW0019 and AT-CFW0020 (US-WF-07): unawaited steps and step bodies that change the enclosing run's state.</summary>
[Trait("Suite", "AT-CFW0019")]
public class WorkflowStepMisuseAnalyzerTests
{
    private static async Task<string[]> Analyze(string body, string members = "")
    {
        var compilation = GeneratorHarness.Compile($$"""
            using System;
            using System.Threading.Tasks;
            using Cloudflare.Workers;
            using Cloudflare.Workers.Workflows;
            namespace Demo;
            [Workflow]
            public partial class W : Workflow<int, int>
            {
                {{members}}
                public override async Task<int> RunAsync(WorkflowEvent<int> evt, WorkflowStep step)
                {
                    {{body}}
                    return 0;
                }
            }
            """);
        Assert.DoesNotContain(compilation.GetDiagnostics(), d => d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error);
        var diagnostics = await compilation.WithAnalyzers([new WorkflowAnalyzer()]).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return diagnostics.Select(d => d.Id + ":" + d.Severity).OrderBy(x => x, StringComparer.Ordinal).ToArray();
    }

    [Theory]
    [InlineData("step.DoAsync(\"a\", () => Task.FromResult(1));")]
    [InlineData("step.SleepAsync(\"a\", TimeSpan.Zero);")]
    [InlineData("_ = step.DoAsync(\"a\", () => Task.FromResult(1));")]
    [InlineData("step.WaitForEventAsync<int>(\"a\", \"t\");")]
    [InlineData("step.DoAsync(\"a\", () => Task.FromResult(1)).ConfigureAwait(false);")]
    [InlineData("var t = step.DoAsync(\"a\", () => Task.FromResult(1));")]
    [InlineData("var t = step.SleepAsync(\"a\", TimeSpan.Zero).ConfigureAwait(false);")]
    public async Task CFW0019_flags_a_step_whose_task_is_dropped(string code)
    {
        Assert.Equal(["CFW0019:Warning"], await Analyze(code));
    }

    [Theory]
    [InlineData("await step.DoAsync(\"a\", () => Task.FromResult(1));")]
    [InlineData("var t = step.DoAsync(\"a\", () => Task.FromResult(1)); await t;")]
    [InlineData("var a = step.DoAsync(\"a\", () => Task.FromResult(1)); var b = step.DoAsync(\"b\", () => Task.FromResult(2)); await Task.WhenAll(a, b);")]
    [InlineData("return await step.DoAsync(\"a\", () => Task.FromResult(1));")]
    [InlineData("var n = await step.DoAsync(\"a\", () => Task.FromResult(1)).ConfigureAwait(false);")]
    [InlineData("await step.SleepAsync(\"a\", TimeSpan.Zero).ConfigureAwait(false);")]
    [InlineData("var t = step.DoAsync(\"a\", () => Task.FromResult(1)); var u = t; await u;")]
    public async Task CFW0019_accepts_awaited_returned_and_collected_steps(string code)
    {
        Assert.Empty(await Analyze(code));
    }

    [Theory]
    [InlineData("var n = 0; await step.DoAsync(\"a\", () => { n = 1; return Task.FromResult(n); });", "the local 'n'")]
    [InlineData("var n = 0; await step.DoAsync(\"a\", () => { n++; return Task.FromResult(n); });", "the local 'n'")]
    [InlineData("var n = 0; await step.DoAsync(\"a\", () => { n += 2; return Task.FromResult(n); });", "the local 'n'")]
    [InlineData("await step.DoAsync(\"a\", () => { _count = 1; return Task.FromResult(1); });", "the field '_count'")]
    [InlineData("await step.DoAsync(\"a\", () => { s_total++; return Task.FromResult(1); });", "the field 's_total'")]
    [InlineData("var box = new Box(); await step.DoAsync(\"a\", () => { box.Value = 1; return Task.FromResult(1); });", "the property 'Value' of the captured 'box'")]
    [InlineData("var box = new Box(); await step.DoAsync(\"a\", () => { box.Field = 1; return Task.FromResult(1); });", "the field 'Field' of the captured 'box'")]
    [InlineData("var box = new Box(); await step.DoAsync(\"a\", () => { box.Inner.Value += 1; return Task.FromResult(1); });", "the property 'Value' of the captured 'box'")]
    public async Task CFW0020_flags_a_step_body_that_changes_state_of_the_run(string code, string _)
    {
        Assert.Equal(["CFW0020:Warning"], await Analyze(code, "private int _count; private static int s_total; private class Box { public int Value { get; set; } public int Field; public Box Inner => this; }"));
    }

    [Theory]
    [InlineData("var n = await step.DoAsync(\"a\", () => { var local = 1; local++; return Task.FromResult(local); });")]
    [InlineData("var r = await step.DoAsync(\"a\", () => Task.FromResult(evt.Payload + 1));")]
    [InlineData("var n = 0; await step.DoAsync(\"a\", () => Task.FromResult(n + 1)); n = 3;")]
    [InlineData("var list = new System.Collections.Generic.List<int>(); await step.DoAsync(\"a\", () => { list.Add(1); return Task.FromResult(1); });")]
    [InlineData("var n = 0; n++; var f = () => { n++; };")]
    [InlineData("var n = await step.DoAsync(\"a\", () => { var box = new Box(); box.Value = 1; return Task.FromResult(box.Value); });")]
    public async Task CFW0020_accepts_locals_of_the_body_reads_and_changes_outside_steps(string code)
    {
        Assert.DoesNotContain("CFW0020:Warning", await Analyze(code, "private class Box { public int Value { get; set; } }"));
    }
}
