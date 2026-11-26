using System.Diagnostics;
using System.Text;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>Runs an external process with a hard timeout; on timeout the whole process tree (by PID) is killed.</summary>
internal static class ProcessRunner
{
    internal sealed record Result(int ExitCode, bool TimedOut, string Output)
    {
        public bool Succeeded => ExitCode == 0 && !TimedOut;
    }

    internal static Result Run(string fileName, IEnumerable<string> args, string workingDirectory, TimeSpan timeout, IDictionary<string, string?>? environment = null)
    {
        var info = new ProcessStartInfo(fileName)
        {
            WorkingDirectory = workingDirectory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        // A deterministic environment: no inherited CI flag, no MSBuild node reuse leaking between fixtures.
        info.Environment["CI"] = "";
        info.Environment["MSBUILDDISABLENODEREUSE"] = "1";
        info.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
        info.Environment["DOTNET_NOLOGO"] = "1";
        if (environment is not null)
        {
            foreach (var (key, value) in environment)
            {
                if (value is null) info.Environment.Remove(key);
                else info.Environment[key] = value;
            }
        }

        var output = new StringBuilder();
        using var process = new Process { StartInfo = info };
        process.OutputDataReceived += (_, e) => { if (e.Data is not null) lock (output) output.AppendLine(e.Data); };
        process.ErrorDataReceived += (_, e) => { if (e.Data is not null) lock (output) output.AppendLine(e.Data); };
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        var timedOut = false;
        if (!process.WaitForExit(timeout))
        {
            timedOut = true;
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
                // exited in the meantime
            }

            process.WaitForExit(TimeSpan.FromSeconds(10));
        }
        else
        {
            process.WaitForExit(); // flush the async readers
        }

        lock (output) return new Result(timedOut ? -1 : process.ExitCode, timedOut, output.ToString());
    }
}
