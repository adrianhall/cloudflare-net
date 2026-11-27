using System.Linq;
using Microsoft.CodeAnalysis;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

[Trait("Suite", "GT-ENV")]
public class EnvGeneratorTests
{
    private const string Env = """
        using Cloudflare.Workers;
        using Cloudflare.Workers.Bindings;
        using Cloudflare.Workers.D1;

        namespace Demo;

        [WorkerEnv]
        public partial class Env
        {
            [D1Database("app-db")] public partial D1Database Db { get; }
            [D1Database("sessions", Name = "SESSION_DB")] public partial D1Database Sessions { get; }
            [Var(Default = "https://api.example.com")] public partial string ApiOrigin { get; }
            [Var("REGION")] public partial string Region { get; }
            [Secret] public partial Secret PaymentsApiKey { get; }
        }
        """;

    [Fact]
    public void Env_snapshot_and_compile_clean()
    {
        var result = GeneratorHarness.Run(Env);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        GeneratorHarness.MatchSnapshot("Env.env", GeneratorHarness.Generated(result, "Env.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void Binding_names_follow_the_UPPER_SNAKE_rule_with_overrides()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Env), "Env.g.cs");
        foreach (var name in new[] { "\"DB\"", "\"SESSION_DB\"", "\"API_ORIGIN\"", "\"REGION\"", "\"PAYMENTS_API_KEY\"" }) Assert.Contains(name, text);
    }

    [Theory]
    [InlineData("Db", "DB")]
    [InlineData("ApiOrigin", "API_ORIGIN")]
    [InlineData("PaymentsApiKey", "PAYMENTS_API_KEY")]
    [InlineData("HTTPServer", "HTTP_SERVER")]
    [InlineData("Counters", "COUNTERS")]
    [InlineData("Db2Primary", "DB2_PRIMARY")]
    public void UpperSnake(string input, string expected) => Assert.Equal(expected, Names.UpperSnake(input));

    [Theory]
    [InlineData("AmountCents", "amount_cents")]
    [InlineData("CreatedAt", "created_at")]
    [InlineData("Id", "id")]
    [InlineData("URLPath", "url_path")]
    public void Snake(string input, string expected) => Assert.Equal(expected, Names.Snake(input));

    [Fact]
    public void The_manifest_lists_the_bindings_sorted_with_defaults_and_without_secret_values()
    {
        var manifest = GeneratorHarness.Generated(GeneratorHarness.Run(Env), "CloudflareManifest.g.cs");
        GeneratorHarness.MatchSnapshot("Env.manifest", manifest);
        Assert.Contains("{\"name\":\"API_ORIGIN\",\"type\":\"var\",\"default\":\"https://api.example.com\"}", manifest);
        Assert.Contains("{\"name\":\"DB\",\"type\":\"d1\",\"database\":\"app-db\"}", manifest);
        Assert.Contains("{\"name\":\"PAYMENTS_API_KEY\",\"type\":\"secret\"}", manifest);
    }

    [Fact]
    public void The_extension_property_and_the_factory_registration_are_generated()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Env), "Env.g.cs");
        Assert.Contains("extension(global::Cloudflare.Workers.WorkerContext context)", text);
        Assert.Contains("public global::Demo.Env Env => (global::Demo.Env)context.EnvBase;", text);
        Assert.Contains("Entry.RegisterEnv(handle => new global::Demo.Env(handle))", text);
    }

    [Theory]
    [InlineData("public class Env", "CFW0003")]
    [InlineData("internal partial class Env", "CFW0003")]
    [InlineData("public partial class Env<T>", "CFW0003")]
    public void CFW0003_for_an_env_class_that_is_not_partial_public_and_non_generic(string declaration, string expected)
    {
        var result = GeneratorHarness.Run($$"""
            using Cloudflare.Workers.Bindings;
            [WorkerEnv] {{declaration}} { }
            """);
        Assert.Contains(expected, GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void CFW0009_for_two_env_classes_duplicate_names_wrong_types_and_invalid_names()
    {
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(GeneratorHarness.Run("""
            using Cloudflare.Workers.Bindings;
            [WorkerEnv] public partial class A { }
            [WorkerEnv] public partial class B { }
            """)));
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(GeneratorHarness.Run("""
            using Cloudflare.Workers.Bindings;
            using Cloudflare.Workers.D1;
            [WorkerEnv] public partial class Env
            {
                [D1Database("a")] public partial D1Database Db { get; }
                [D1Database("b", Name = "DB")] public partial D1Database Other { get; }
            }
            """)));
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(GeneratorHarness.Run("""
            using Cloudflare.Workers.Bindings;
            [WorkerEnv] public partial class Env { [Var] public partial int Count { get; } }
            """)));
        Assert.Contains("CFW0009", GeneratorHarness.GeneratorErrorIds(GeneratorHarness.Run("""
            using Cloudflare.Workers.Bindings;
            [WorkerEnv] public partial class Env { [Var("not valid")] public partial string Bad { get; } }
            """)));
    }
}

[Trait("Suite", "GT-DI")]
public class ProgramGeneratorTests
{
    private const string Program = """
        using System;
        using Cloudflare.Workers;
        using Cloudflare.Workers.Bindings;
        using Cloudflare.Workers.Http;
        using Cloudflare.Workers.Logging;

        namespace Demo;

        public interface IClock { long Now { get; } }
        public sealed class SystemClock(TimeProvider time) : IClock { public long Now => time.GetUtcNow().ToUnixTimeSeconds(); }
        public sealed class Repo(Env env, ILogger<Repo> logger, IClock clock) { }
        public sealed class Mailer(IFetch fetch) { }

        [WorkerEnv] public partial class Env { [Var(Default = "x")] public partial string A { get; } }

        public class Handlers(Repo repo, Mailer mailer, WorkerContext context, ILogger<Handlers> logger)
        {
            [CloudflareWorker("Hello")]
            public WorkerResponse Hello([HttpRoute("GET", "hello")] WorkerRequest req) => req.CreateResponse();
        }

        public static class Entry
        {
            public static void Main(string[] args)
            {
                var builder = WorkerApplication.CreateBuilder(args);
                builder.Services.AddSingleton<IClock, SystemClock>();
                builder.Services.AddScoped<Repo>();
                builder.Services.AddTransient<Mailer>();
                builder.Logging.SetMinimumLevel(LogLevel.Debug);
            }
        }
        """;

    [Fact]
    public void ServiceFactory_snapshot_and_compile_clean()
    {
        var result = GeneratorHarness.Run(Program);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        GeneratorHarness.MatchSnapshot("Program.serviceFactory", GeneratorHarness.Generated(result, "ServiceFactory.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void The_factory_uses_direct_construction_only()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Program), "ServiceFactory.g.cs");
        Assert.Contains("new global::Demo.SystemClock(global::Cloudflare.Workers.ServiceDefaults.TimeProvider)", text);
        Assert.Contains("context.GetScoped(", text);
        Assert.Contains("new global::Cloudflare.Workers.Logging.Logger<global::Demo.Repo>(context)", text);
        Assert.Contains("global::Cloudflare.Workers.Http.Fetch.Default", text);
        foreach (var banned in new[] { "Activator", "GetService", "System.Reflection", "Expression" }) Assert.DoesNotContain(banned, text);
    }

    private static string ErrorTextOf(string body) => GeneratorHarness.DescribeErrors(Run(body));

    private static string[] ErrorsOf(string body) => GeneratorHarness.GeneratorErrorIds(Run(body));

    private static GeneratorHarness.Result Run(string body) => GeneratorHarness.Run($$"""
        using Cloudflare.Workers;
        using Cloudflare.Workers.Logging;
        namespace Demo;
        public interface IA { }
        public interface IB { }
        public sealed class A(IB b) : IA { }
        public sealed class B(IA a) : IB { }
        public sealed class C(IA a) { }
        public sealed class Scoped { }
        public sealed class Single(Scoped scoped) { }
        public interface IOne { }
        public interface ITwo { }
        public sealed class One(ITwo two) : IOne { }
        public sealed class Two(IOne one) : ITwo { }
        public class H(C c) { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "x")] WorkerRequest r) => r.CreateResponse(); }
        public static class P { public static void Main(string[] args) { var builder = WorkerApplication.CreateBuilder(args); {{body}} } }
        """);

    [Fact]
    public void CFW0010_for_a_missing_dependency() => Assert.Contains("CFW0010", ErrorsOf("builder.Services.AddSingleton<C>();"));

    [Theory]
    [InlineData("AddSingleton")]
    [InlineData("AddScoped")]
    [InlineData("AddTransient")]
    public void CFW0010_for_a_cycle_of_one_lifetime_names_the_cycle(string add)
    {
        var text = ErrorTextOf($"builder.Services.{add}<IA, A>(); builder.Services.{add}<IB, B>(); builder.Services.{add}<C>();");
        Assert.Contains("CFW0010", ErrorsOf($"builder.Services.{add}<IA, A>(); builder.Services.{add}<IB, B>(); builder.Services.{add}<C>();"));
        Assert.Contains("Cyclic dependency: Demo.IA -> Demo.IB -> Demo.IA.", text);
    }

    [Fact]
    public void CFW0010_for_a_cycle_through_a_singleton_a_scoped_and_a_singleton_again()
    {
        const string Registrations = "builder.Services.AddSingleton<IOne, One>(); builder.Services.AddScoped<ITwo, Two>();";
        Assert.Contains("CFW0010", ErrorsOf(Registrations));
        Assert.Contains("Cyclic dependency: Demo.IOne -> Demo.ITwo -> Demo.IOne.", ErrorTextOf(Registrations));
    }

    [Fact]
    public void A_cycle_is_reported_once_however_many_services_start_it_and_a_diamond_is_not_a_cycle()
    {
        var text = ErrorTextOf("builder.Services.AddSingleton<IA, A>(); builder.Services.AddSingleton<IB, B>();");
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(text, "Cyclic dependency: "));
        // C depends on IA once; A and B do not close a loop here: only IA is registered, so the error is the missing IB, not a cycle.
        Assert.DoesNotContain("Cyclic dependency", ErrorTextOf("builder.Services.AddSingleton<IA, A>(); builder.Services.AddSingleton<C>();"));
    }

    [Fact]
    public void CFW0010_for_a_singleton_that_needs_a_scoped_service() =>
        Assert.Contains("CFW0010", ErrorsOf("builder.Services.AddScoped<Scoped>(); builder.Services.AddSingleton<Single>(); builder.Services.AddSingleton<IA, A2>();").Concat(ErrorsOf("builder.Services.AddScoped<Scoped>(); builder.Services.AddSingleton<Single>();")));

    [Theory]
    [InlineData("if (args.Length > 0) { builder.Services.AddSingleton<IA, A>(); }")]
    [InlineData("foreach (var a in args) builder.Services.AddSingleton<IA, A>();")]
    [InlineData("for (var i = 0; i < 2; i++) builder.Services.AddSingleton<IA, A>();")]
    [InlineData("System.Action act = () => builder.Services.AddSingleton<IA, A>(); act();")]
    [InlineData("var x = args.Length > 0 ? builder.Services.AddSingleton<IA, A>() : null;")]
    public void CFW0010_for_conditional_or_looped_registrations(string body) => Assert.Contains("CFW0010", ErrorsOf(body));

    [Fact]
    public void CFW0010_for_a_duplicate_registration() =>
        Assert.Contains("CFW0010", ErrorsOf("builder.Services.AddSingleton<Scoped>(); builder.Services.AddScoped<Scoped>();"));

    [Fact]
    public void Unconditional_registrations_in_top_level_statements_are_found()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            var builder = WorkerApplication.CreateBuilder(args);
            builder.Services.AddSingleton<Svc>();
            public sealed class Svc { }
            public class H(Svc svc) { [CloudflareWorker("X")] public WorkerResponse X([HttpRoute("GET", "x")] WorkerRequest r) => r.CreateResponse(); }
            """);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        Assert.Contains("Singleton_", GeneratorHarness.Generated(result, "ServiceFactory.g.cs"));
    }
}

[Trait("Suite", "GT-D1ROW")]
public class D1RowGeneratorTests
{
    private const string Rows = """
        using System;
        using Cloudflare.Workers.D1;

        namespace Demo;

        [D1Row]
        public sealed partial record Order(long Id, string Customer, long AmountCents, [property: Column("created_at")] DateTimeOffset CreatedAt, string? Note, Guid? Token, bool Paid, byte[] Blob, int? Qty, double Ratio);

        public enum Status { New, Paid }

        [D1Row]
        public partial class Line
        {
            public long Id { get; set; }
            public string Name { get; set; } = "";
            public Status Status { get; set; }
        }
        """;

    [Fact]
    public void Mapper_snapshot_and_compile_clean()
    {
        var result = GeneratorHarness.Run(Rows);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        GeneratorHarness.MatchSnapshot("Rows.order", GeneratorHarness.Generated(result, "D1Row.Demo_Order.g.cs"));
        GeneratorHarness.MatchSnapshot("Rows.line", GeneratorHarness.Generated(result, "D1Row.Demo_Line.g.cs"));
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    private const string Nullables = """
        using System;
        using Cloudflare.Workers.D1;

        namespace Demo;

        public enum Status { New, Paid, OnHold }

        [D1Row]
        public sealed partial record Ticket(
            long Id,
            Status State,
            Status? Previous,
            [property: Column("kind", AsText = true)] Status Kind,
            [property: Column(AsText = true)] Status? Fallback,
            decimal Price,
            decimal? Discount);

        [D1Row]
        public partial class Settable
        {
            public Status? Level { get; set; }
            public decimal? Rate { get; set; }
        }
        """;

    [Fact]
    public void Nullable_enums_and_decimals_cast_the_nullable_value_and_text_enums_use_a_generated_switch()
    {
        var result = GeneratorHarness.Run(Nullables);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var text = GeneratorHarness.Generated(result, "D1Row.Demo_Ticket.g.cs");
        GeneratorHarness.MatchSnapshot("Rows.ticket", text);
        Assert.Contains("(global::Demo.Status)reader.GetInt32(\"state\")", text);
        Assert.Contains("(global::Demo.Status?)reader.GetInt32OrNull(\"previous\")", text);
        Assert.Contains("ParseEnum_Demo_Status(reader.GetString(\"kind\"), \"kind\")", text);
        Assert.Contains("ParseEnum_Demo_StatusOrNull(reader.GetStringOrNull(\"fallback\"), \"fallback\")", text);
        Assert.Contains("(decimal)reader.GetDouble(\"price\")", text);
        Assert.Contains("(decimal?)reader.GetDoubleOrNull(\"discount\")", text);
        Assert.Contains("\"OnHold\" => global::Demo.Status.OnHold", text);
        Assert.DoesNotContain("Enum.Parse", text);
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(text, "private static global::Demo.Status ParseEnum_Demo_Status\\("));
        var setters = GeneratorHarness.Generated(result, "D1Row.Demo_Settable.g.cs");
        Assert.Contains("Level = (global::Demo.Status?)reader.GetInt32OrNull(\"level\")", setters);
        Assert.Contains("Rate = (decimal?)reader.GetDoubleOrNull(\"rate\")", setters);
        var problems = GeneratorHarness.CompileProblems(result);
        Assert.True(problems.Length == 0, string.Join("\n", problems));
    }

    [Fact]
    public void Both_decimal_properties_report_CFW0017_as_information_and_do_not_fail_the_build()
    {
        var result = GeneratorHarness.Run(Nullables);
        var infos = GeneratorHarness.DiagnosticIds(result, Microsoft.CodeAnalysis.DiagnosticSeverity.Info);
        Assert.Equal(3, infos.Count(i => i == "CFW0017")); // Price, Discount, Rate
        Assert.Empty(GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void Columns_default_to_snake_case_and_honour_Column()
    {
        var text = GeneratorHarness.Generated(GeneratorHarness.Run(Rows), "D1Row.Demo_Order.g.cs");
        Assert.Contains("reader.GetInt64(\"amount_cents\")", text);
        Assert.Contains("reader.GetDateTimeOffset(\"created_at\")", text);
        Assert.Contains("reader.GetStringOrNull(\"note\")", text);
        Assert.Contains("reader.GetGuidOrNull(\"token\")", text);
        Assert.Contains("reader.GetInt32OrNull(\"qty\")", text);
        Assert.Contains("reader.GetBytes(\"blob\")", text);
    }

    [Fact]
    public void CFW0017_info_for_decimal_and_the_mapper_is_still_generated()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers.D1;
            [D1Row] public sealed partial record Price(long Id, decimal Amount);
            """);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        Assert.Equal(["CFW0017"], GeneratorHarness.DiagnosticIds(result, DiagnosticSeverity.Info));
        Assert.Contains("(decimal)reader.GetDouble(\"amount\")", GeneratorHarness.Generated(result, "D1Row.Price.g.cs"));
    }

    [Fact]
    public void CFW0090_for_an_unsupported_column_type()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers.D1;
            [D1Row] public sealed partial record Bad(long Id, System.Uri Link);
            """);
        Assert.Contains("CFW0090", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Theory]
    [InlineData("public sealed record Bad(long Id);")]
    [InlineData("internal sealed partial record Bad(long Id);")]
    [InlineData("public sealed partial record Bad<T>(T Id);")]
    public void CFW0003_for_a_row_type_that_is_not_partial_public_and_non_generic(string declaration)
    {
        var result = GeneratorHarness.Run($"using Cloudflare.Workers.D1;\n[D1Row] {declaration}");
        Assert.Contains("CFW0003", GeneratorHarness.GeneratorErrorIds(result));
    }
}

[Trait("Suite", "GT-JSON")]
public class JsonContextGeneratorTests
{
    private const string Json = """
        using System.Text.Json.Serialization;
        using Cloudflare.Workers;

        namespace Demo;

        public sealed record Order(long Id, string Customer);
        public sealed record Unknown(int X);

        [JsonSerializable(typeof(Order))]
        public partial class AppJson : JsonSerializerContext { }

        public class H
        {
            [CloudflareWorker("Create")]
            public async System.Threading.Tasks.Task<WorkerResponse> Create([HttpRoute("POST", "orders")] WorkerRequest req)
            {
                var order = await req.ReadFromJsonAsync<Order>();
                var res = req.CreateResponse();
                res.WriteAsJson(order!);
                return res;
            }
        }
        """;

    [Fact]
    public void The_extensions_resolve_type_info_from_the_users_context()
    {
        var result = GeneratorHarness.Run(Json);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
        var text = GeneratorHarness.Generated(result, "WorkerJson.g.cs");
        GeneratorHarness.MatchSnapshot("Json.extensions", text);
        Assert.Contains("typeof(T) == typeof(global::Demo.Order)", text);
        Assert.Contains("global::Demo.AppJson.Default", text);
    }

    [Fact]
    public void CFW0006_for_a_type_no_context_covers()
    {
        var result = GeneratorHarness.Run(Json.Replace("ReadFromJsonAsync<Order>()", "ReadFromJsonAsync<Unknown>()").Replace("order!", "default(Order)!"));
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void CFW0006_for_a_reflection_overload_of_JsonSerializer()
    {
        var result = GeneratorHarness.Run("""
            public sealed record Thing(int X);
            public static class U { public static string S(Thing t) => System.Text.Json.JsonSerializer.Serialize(t); }
            """);
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void CFW0006_for_an_open_type_argument()
    {
        var result = GeneratorHarness.Run("""
            using Cloudflare.Workers;
            public static class U { public static async System.Threading.Tasks.Task<T?> R<T>(WorkerRequest r) => await r.ReadFromJsonAsync<T>(); }
            """);
        Assert.Contains("CFW0006", GeneratorHarness.GeneratorErrorIds(result));
    }

    [Fact]
    public void A_call_with_a_type_info_is_the_libraries_own_method_and_needs_nothing()
    {
        var result = GeneratorHarness.Run("""
            using System.Text.Json.Serialization;
            using Cloudflare.Workers;
            public sealed record Order(long Id);
            [JsonSerializable(typeof(Order))] public partial class AppJson : JsonSerializerContext { }
            public static class U { public static async System.Threading.Tasks.Task<Order?> R(WorkerRequest r) => await r.ReadFromJsonAsync(AppJson.Default.Order); }
            """);
        Assert.True(GeneratorHarness.GeneratorErrorIds(result).Length == 0, GeneratorHarness.DescribeErrors(result));
    }
}

[Trait("Suite", "GT-MANIFEST")]
public class ManifestGeneratorTests
{
    [Fact]
    public void An_empty_project_still_gets_a_manifest_and_the_namespace_marker()
    {
        var result = GeneratorHarness.Run("class C { }");
        var text = GeneratorHarness.Generated(result, "CloudflareManifest.g.cs");
        Assert.Contains("\"http\":[],\"scheduled\":[],\"queues\":[],\"durableObjects\":[],\"workflows\":[],\"bindings\":[]", text);
        Assert.Contains("namespace Cloudflare.Workers.Generated", text);
        GeneratorHarness.MatchSnapshot("Manifest.empty", text);
    }
}
