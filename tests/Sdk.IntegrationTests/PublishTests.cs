using System.Text.Json;
using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

[Collection("published-hello")]
[Trait("Suite", "MT-SDK-PUBLISH")]
public class PublishTests(PublishedHelloFixture hello)
{
    [Fact]
    public void Publish_succeeds_with_the_packaging_steps_and_no_trim_or_aot_warnings()
    {
        var output = hello.PublishResult.Output;
        Assert.True(hello.PublishResult.Succeeded, output);
        Assert.Contains("cfw-stage: staged", output);
        Assert.Contains("cfw-scan:", output);
        Assert.Contains("0 finding(s)", output);
        Assert.Contains("cfw-report:", output);
        Assert.DoesNotMatch(@"warning IL[23]\d{3}", output);
        Assert.DoesNotContain("warning CFW", output);
    }

    [Fact]
    public void A_consuming_Worker_build_with_the_code_fix_assembly_present_has_no_CS8034_and_no_AD0001()
    {
        // The code fixes (CFW0004) ship as a second analyzer asset of Cloudflare.Workers. A consumer that loads it must neither fail to load it (CS8034) nor see an analyzer crash (AD0001).
        using (var package = System.IO.Compression.ZipFile.OpenRead(Path.Combine(Repo.Feed, $"Cloudflare.Workers.{Repo.Version}.nupkg")))
        {
            var analyzers = package.Entries.Select(e => e.FullName).Where(n => n.StartsWith("analyzers/dotnet/cs/", StringComparison.Ordinal)).ToArray();
            Assert.Contains("analyzers/dotnet/cs/Cloudflare.Workers.CodeFixes.dll", analyzers);
            Assert.Contains("analyzers/dotnet/cs/Cloudflare.Workers.Generators.dll", analyzers);
        }

        var output = hello.PublishResult.Output;
        Assert.True(hello.PublishResult.Succeeded, output);
        Assert.DoesNotContain("CS8034", output);
        Assert.DoesNotContain("AD0001", output);
        Assert.DoesNotMatch(@"warning CS\d+", output);
    }

    [Fact]
    public void The_worker_folder_has_the_spec_layout()
    {
        var w = hello.WorkerDir;
        foreach (var file in new[]
        {
            "worker.mjs", "host.mjs", "host-entries.mjs", "host-imports.mjs", "host-scheduler.mjs", "host-config.generated.mjs", "build-info.generated.mjs",
            "dotnet/dotnet.js", "dotnet/dotnet.runtime.js", "dotnet/dotnet.native.js", "dotnet/dotnet.native.wasm", "dotnet/boot.generated.mjs", "dotnet/stage-manifest.json",
            "dotnet/managed/System.Private.CoreLib.bin", "dotnet/managed/Cloudflare.Workers.bin", "dotnet/managed/Fixture.bin",
        })
        {
            Assert.True(File.Exists(Path.Combine(w, file)), $"missing {file}");
        }

        // Assemblies are .bin Data modules (DEC-29); nothing else ships: no dll, symbols, maps or precompressed copies.
        var all = System.IO.Directory.GetFiles(w, "*", SearchOption.AllDirectories).Select(f => Path.GetRelativePath(w, f)).ToList();
        Assert.DoesNotContain(all, f => f.Contains("host-test-hooks"));
        Assert.DoesNotContain(all, f => f.EndsWith(".dll") || f.EndsWith(".pdb") || f.EndsWith(".map") || f.EndsWith(".gz") || f.EndsWith(".br"));
        foreach (var file in new[] { "size-report.json", "size-report.md", "tools/verify-stamp.mjs", "tools/cfw-scan.mjs" })
        {
            Assert.True(File.Exists(Path.Combine(hello.ReportsDir, file)), $"missing reports/{file}");
        }

    }

    [Fact]
    public void The_size_report_states_the_mode_and_the_hello_upload_is_inside_the_budget()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(hello.ReportsDir, "size-report.json")));
        var root = doc.RootElement;
        Assert.False(root.GetProperty("aot").GetBoolean());
        Assert.Equal("11.0.0", root.GetProperty("runtime").GetString());
        var total = root.GetProperty("total").GetProperty("bytes").GetInt64();
        Assert.InRange(total, 1, 6L * 1024 * 1024);
        Assert.InRange(root.GetProperty("host").GetProperty("bytes").GetInt64(), 1, 96 * 1024); // the host JS carries the DO entries, lock lending and its token checks
    }

    [Fact]
    public void The_fragment_is_generated_in_the_project_root_without_secrets()
    {
        var fragment = File.ReadAllText(hello.Project.Path_("cloudflare.dotnet.ts"));
        Assert.Contains("entrypoint: \"./bin/worker/worker.mjs\"", fragment);
        Assert.DoesNotMatch("(?i)secret|token|password", fragment);
    }

    [Fact]
    public void Scan_and_stamp_verification_pass_on_the_published_folder()
    {
        var scan = ProcessRunner.Run("node", [Path.Combine(hello.ReportsDir, "tools", "cfw-scan.mjs"), hello.WorkerDir, "--runtime", "11.0.0"], hello.Project.Directory, TimeSpan.FromMinutes(1));
        Assert.True(scan.Succeeded, scan.Output);
        var stamp = ProcessRunner.Run("node", [Path.Combine(hello.ReportsDir, "tools", "verify-stamp.mjs"), hello.WorkerDir], hello.Project.Directory, TimeSpan.FromMinutes(1));
        Assert.True(stamp.Succeeded, stamp.Output);
        // The npm predeploy form: run from the project directory without arguments.
        var predeploy = ProcessRunner.Run("node", ["bin/worker.reports/tools/verify-stamp.mjs"], hello.Project.Directory, TimeSpan.FromMinutes(1));
        Assert.True(predeploy.Succeeded, predeploy.Output);
    }

    [Fact]
    public void A_tampered_file_fails_stamp_verification()
    {
        var copy = Path.Combine(hello.Project.Directory, "tamper");
        CopyDirectory(hello.WorkerDir, copy);
        File.AppendAllText(Path.Combine(copy, "host.mjs"), "\n// tampered\n");
        var stamp = ProcessRunner.Run("node", [Path.Combine(hello.ReportsDir, "tools", "verify-stamp.mjs"), copy], hello.Project.Directory, TimeSpan.FromMinutes(1));
        Assert.Equal(1, stamp.ExitCode);
        Assert.Contains("stamp mismatch", stamp.Output);
    }

    [Fact]
    public void A_forbidden_construct_in_the_output_is_CFW2004()
    {
        var copy = Path.Combine(hello.Project.Directory, "evil");
        CopyDirectory(hello.WorkerDir, copy);
        File.AppendAllText(Path.Combine(copy, "host-entries.mjs"), "\nexport const evil = eval(\"1\");\n");
        var scan = ProcessRunner.Run("node", [Path.Combine(hello.ReportsDir, "tools", "cfw-scan.mjs"), copy, "--runtime", "11.0.0"], hello.Project.Directory, TimeSpan.FromMinutes(1));
        Assert.Equal(1, scan.ExitCode);
        Assert.Contains("error CFW2004: [eval]", scan.Output);
    }

    internal static void CopyDirectory(string from, string to)
    {
        System.IO.Directory.CreateDirectory(to);
        foreach (var file in System.IO.Directory.GetFiles(from, "*", SearchOption.AllDirectories))
        {
            var target = Path.Combine(to, Path.GetRelativePath(from, file));
            System.IO.Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target);
        }
    }
}

[Collection("published-hello")]
[Trait("Suite", "MT-SDK-PUBLISH")]
public class PublishFailureTests(PublishedHelloFixture hello)
{
    [Fact]
    public void Exceeding_the_size_budget_is_CFW2001_and_Warning_mode_only_warns()
    {
        var error = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareSizeBudgetKB=1000");
        Assert.False(error.Succeeded);
        Assert.Contains("error CFW2001", error.Output);

        var warning = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareSizeBudgetKB=1000", "-p:CloudflareSizeBudgetMode=Warning");
        Assert.True(warning.Succeeded, warning.Output);
        Assert.Contains("warning CFW2001", warning.Output);

        var off = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareSizeBudgetKB=1000", "-p:CloudflareSizeBudgetMode=Off");
        Assert.True(off.Succeeded, off.Output);
        Assert.DoesNotContain("CFW2001", off.Output);

        // Leave the fixture in its published state for the other tests.
        Assert.True(hello.Project.Dotnet("publish", "-c", "Release", "--nologo").Succeeded);
    }

    [Fact]
    public void An_untested_servicing_runtime_publishes_with_a_CFW2008_warning_and_scans_against_the_baseline_list()
    {
        var result = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareRuntimeVersionLabel=11.0.3");
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("warning CFW2008", result.Output);
        Assert.Contains("0 finding(s)", result.Output);
        Assert.True(hello.Project.Dotnet("publish", "-c", "Release", "--nologo").Succeeded);
    }

    [Fact]
    public void An_untested_major_minor_is_a_CFW2008_error_unless_the_override_is_set_and_then_the_nearest_list_applies()
    {
        var refused = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareRuntimeVersionLabel=12.0.0");
        Assert.False(refused.Succeeded);
        Assert.Contains("error CFW2008", refused.Output);

        var allowed = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareRuntimeVersionLabel=12.0.0", "-p:CloudflareAllowUntestedRuntime=true");
        Assert.True(allowed.Succeeded, allowed.Output);
        Assert.Contains("warning CFW2008", allowed.Output);
        Assert.Contains("using the allow list of 11.0.0", allowed.Output);
        Assert.True(hello.Project.Dotnet("publish", "-c", "Release", "--nologo").Succeeded);
    }

    [Fact]
    public void Node_missing_at_publish_is_a_CFW2007_error()
    {
        var result = hello.Project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareNodePath=/nonexistent/node");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2007", result.Output);
        Assert.True(hello.Project.Dotnet("publish", "-c", "Release", "--nologo").Succeeded);
    }
}

[Collection("process-heavy")]
[Trait("Suite", "MT-SDK-PUBLISH")]
public class DeterminismTests
{
    [Fact]
    public void Publishing_twice_gives_identical_bytes()
    {
        using var project = FixtureProject.Create("determinism");
        var first = project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareWorkerDir=" + project.Path_("out-a"));
        Assert.True(first.Succeeded, first.Output);
        // A genuinely fresh build: no incremental state is reused.
        System.IO.Directory.Delete(project.Path_("obj"), recursive: true);
        System.IO.Directory.Delete(project.Path_("bin"), recursive: true);
        var second = project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareWorkerDir=" + project.Path_("out-b"));
        Assert.True(second.Succeeded, second.Output);
        Assert.Equal(FixtureProject.HashTree(project.Path_("out-a")), FixtureProject.HashTree(project.Path_("out-b")));
        Assert.Equal(File.ReadAllText(project.Path_("out-a.reports", "size-report.json")), File.ReadAllText(project.Path_("out-b.reports", "size-report.json")));
    }
}
