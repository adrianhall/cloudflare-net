using System;
using System.Linq;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

[Trait("Suite", "GT-DO")]
public class DurableObjectGeneratorTests
{
    private const string Source = """
        using System;
        using System.Threading.Tasks;
        using Cloudflare.Workers;
        using Cloudflare.Workers.Bindings;
        using Cloudflare.Workers.DurableObjects;
        using Cloudflare.Workers.Generated;

        namespace Demo;

        public sealed record Point(int X, int Y);

        [WorkerEnv]
        public partial class Env
        {
            [DurableObjectBinding] public partial DurableObjectNamespace<Counter> Counters { get; }
            [DurableObjectBinding(Name = "OTHER")] public partial DurableObjectNamespace<Plain> Others { get; }
        }

        [DurableObject]
        public partial class Counter(DurableObjectState state, Env env) : DurableObject(state)
        {
            public ValueTask<long> IncrementAsync(long by = 1) => ValueTask.FromResult(by);
            public int Get() => 1;
            public void Reset() { }
            public Task TouchAsync(string name, bool flag = true, double ratio = 0.5, string? label = null) => Task.CompletedTask;
            public Task<Point> MoveAsync(Point to, Point[] trail) => Task.FromResult(to);
            [RpcName("renamed")] public string Named() => "x";
            [NotRpc] public int Hidden() => 1;
            protected int NotPublic() => 1;
            public static int Static() => 1;
            public override ValueTask AlarmAsync(AlarmInfo info) => ValueTask.CompletedTask;
            public override ValueTask<WorkerResponse> FetchAsync(WorkerRequest request) => ValueTask.FromResult(request.CreateResponse());
        }

        [DurableObject(RenamedFrom = "OldPlain")]
        public partial class Plain(DurableObjectState state) : DurableObject(state)
        {
            public string Ping() => "pong";
        }
        """;

    private static string Src => Source + Ctx.Context("Json", "Demo.Point", "Demo.Point[]");

    [Fact]
    public void Dispatcher_extensions_and_manifest_snapshots_and_compile_clean()
    {
        var result = GeneratorHarness.Run(Src);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var text = GeneratorHarness.Generated(result, "DurableObjects.g.cs");
        GeneratorHarness.MatchSnapshot("Do.objects", text);
        GeneratorHarness.MatchSnapshot("Do.manifest", GeneratorHarness.Generated(result, "CloudflareManifest.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void The_manifest_lists_the_rpc_methods_with_ids_js_names_async_flags_and_the_binding()
    {
        var manifest = GeneratorHarness.Generated(GeneratorHarness.Run(Src), "CloudflareManifest.g.cs");
        Assert.Contains("\"class\":\"Counter\",\"typeId\":0,\"binding\":\"COUNTERS\",\"storage\":\"sqlite\"", manifest);
        Assert.Contains("{\"name\":\"Get\",\"jsName\":\"get\",\"id\":1,\"async\":false}", manifest);
        Assert.Contains("{\"name\":\"IncrementAsync\",\"jsName\":\"incrementAsync\",\"id\":2,\"async\":true}", manifest);
        Assert.Contains("{\"name\":\"MoveAsync\",\"jsName\":\"moveAsync\",\"id\":3,\"async\":true}", manifest);
        Assert.Contains("{\"name\":\"Named\",\"jsName\":\"renamed\",\"id\":4,\"async\":false}", manifest);
        Assert.Contains("\"hasFetch\":true,\"hasAlarm\":true", manifest);
        Assert.DoesNotContain("Hidden", manifest);
        Assert.DoesNotContain("NotPublic", manifest);
        Assert.DoesNotContain("Static", manifest);
        Assert.Contains("\"class\":\"Plain\",\"typeId\":1,\"binding\":\"OTHER\",\"storage\":\"sqlite\",\"renamedFrom\":\"OldPlain\"", manifest);
        Assert.Contains("{\"name\":\"DURABLE\",\"type\":\"durableObject\"".Replace("DURABLE", "COUNTERS") + ",\"class\":\"Counter\"}", manifest);
    }

    [Fact]
    public void The_RPC_envelope_does_not_load_System_Text_Json_for_primitives_and_a_method_without_parameters_reads_no_arguments()
    {
        var plain = GeneratorHarness.Generated(GeneratorHarness.Run("""
            using Cloudflare.Workers.DurableObjects;
            [DurableObject]
            public partial class C(DurableObjectState state) : DurableObject(state)
            {
                public int Ping() => 1;
            }
            """), "DurableObjects.g.cs");
        Assert.DoesNotContain("JsonDocument", plain);
        Assert.DoesNotContain("RpcArgs", plain);
        var withArgs = GeneratorHarness.Generated(GeneratorHarness.Run("""
            using Cloudflare.Workers.DurableObjects;
            [DurableObject]
            public partial class C(DurableObjectState state) : DurableObject(state)
            {
                public int Ping(int x) => x;
            }
            """), "DurableObjects.g.cs");
        Assert.DoesNotContain("JsonDocument", withArgs);
        Assert.Contains("RpcArgs.Parse(argsJson)", withArgs);
        Assert.Contains("RpcJson.Read<int>(json)", withArgs);
    }

    [Fact]
    public void Primitive_types_use_RpcJson_and_other_types_the_context_and_defaults_are_kept()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Src), "DurableObjects.g.cs");
        Assert.Contains("RpcJson.Arg<long>(a, 0, 1L)", text);
        Assert.Contains("RpcJson.Arg<bool>(a, 1, true)", text);
        Assert.Contains("RpcJson.Arg<double>(a, 2, 0.5)", text);
        Assert.Contains("RpcJson.Arg<string>(a, 3, default)", text);
        Assert.Contains("ArgJson<global::Demo.Point>(a, 0, default!)", text);
        Assert.Contains("ArgJson<global::Demo.Point[]>(a, 1, default!)", text);
        Assert.Contains("public static async global::System.Threading.Tasks.ValueTask<long> IncrementAsync(this global::Cloudflare.Workers.DurableObjects.DurableObjectStub<global::Demo.Counter> stub, long by = 1L)", text);
        Assert.DoesNotContain("Hidden", text);
    }

    [Fact]
    public void The_constructor_gets_state_env_and_the_supported_services()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Src), "DurableObjects.g.cs");
        Assert.Contains("0 => new global::Demo.Counter(state, (global::Demo.Env)env)", text);
        Assert.Contains("1 => new global::Demo.Plain(state)", text);
        var services = GeneratorHarness.Run(Src.Replace("public partial class Plain(DurableObjectState state)", "public partial class Plain(DurableObjectState state, Cloudflare.Workers.Logging.ILogger<Plain> logger, Cloudflare.Workers.Http.IFetch fetch, TimeProvider time)"));
        Assert.True(GeneratorHarness.GeneratorErrorIds(services).Length == 0, GeneratorHarness.DescribeErrors(services));
        var unresolved = GeneratorHarness.Run(Src.Replace("public partial class Plain(DurableObjectState state)", "public partial class Plain(DurableObjectState state, Uri uri)"));
        Assert.Contains("CFW0010", GeneratorHarness.GeneratorErrorIds(unresolved));
    }

    [Theory]
    [InlineData("public Task X(System.IO.Stream s) => Task.CompletedTask;")]
    [InlineData("public Task X(Func<int> f) => Task.CompletedTask;")]
    [InlineData("public Task X(ref int i) => Task.CompletedTask;")]
    [InlineData("public Task X(out int i) { i = 0; return Task.CompletedTask; }")]
    [InlineData("public Func<int> X() => () => 1;")]
    [InlineData("public Task<System.IO.Stream> X() => null!;")]
    [InlineData("public Task X(System.Threading.CancellationToken ct) => Task.CompletedTask;")]
    [InlineData("public Task X<T>(T value) => Task.CompletedTask;")]
    [InlineData("public int Id() => 1;")]
    [InlineData("public string FetchAsync(string s) => s;")]
    [InlineData("public int Equals(string s, int i) => 1;")]
    [InlineData("public int Dup(int a) => 1; public int Dup(string b) => 1;")]
    public void CFW0011_for_unsupported_types_and_reserved_or_overloaded_names(string method)
    {
        var result = GeneratorHarness.Run($$"""
            using System;
            using System.Threading.Tasks;
            using Cloudflare.Workers.DurableObjects;
            [DurableObject]
            public partial class C(DurableObjectState state) : DurableObject(state)
            {
                {{method}}
            }
            """);
        Assert.Contains("CFW0011", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void NotRpc_excludes_a_method_that_would_otherwise_be_unsupported()
    {
        var result = GeneratorHarness.Run("""
            using System.Threading.Tasks;
            using Cloudflare.Workers.DurableObjects;
            [DurableObject]
            public partial class C(DurableObjectState state) : DurableObject(state)
            {
                [NotRpc] public Task X(System.IO.Stream s) => Task.CompletedTask;
                [NotRpc] public int Id() => 1;
            }
            """);
        Assert.Empty(GeneratorHarness.GeneratorErrorIds(result));
    }

    [Theory]
    [InlineData("public class C(DurableObjectState state) : DurableObject(state) { }", "CFW0003")]
    [InlineData("public partial class C<T>(DurableObjectState state) : DurableObject(state) { }", "CFW0003")]
    [InlineData("internal partial class C(DurableObjectState state) : DurableObject(state) { }", "CFW0003")]
    [InlineData("public partial class C { }", "CFW0090")]
    public void A_DurableObject_class_must_be_partial_public_non_generic_and_derive_from_the_base(string declaration, string expected)
    {
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers.DurableObjects;
            [DurableObject]
            {{declaration}}
            """);
        Assert.Contains(expected, GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void An_RPC_type_outside_every_context_is_CFW0006_and_a_binding_to_a_class_that_is_not_a_DurableObject_is_CFW0009()
    {
        var uncovered = GeneratorHarness.Run(Source); // Point has no context
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(uncovered));
        var badBinding = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            using Cloudflare.Workers.Bindings;
            using Cloudflare.Workers.DurableObjects;
            public class NotAnObject(DurableObjectState state) : DurableObject(state) { }
            [WorkerEnv]
            public partial class Env { [DurableObjectBinding] public partial DurableObjectNamespace<NotAnObject> Things { get; } }
            """);
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(badBinding));
    }

    [Fact]
    public void Two_classes_with_the_same_simple_name_are_rejected_because_the_exported_JavaScript_class_name_is_the_simple_name()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers.DurableObjects;
            namespace A { [DurableObject] public partial class Same(DurableObjectState state) : DurableObject(state) { } }
            namespace B { [DurableObject] public partial class Same(DurableObjectState state) : DurableObject(state) { } }
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }
}
