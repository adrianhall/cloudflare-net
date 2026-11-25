using System.Runtime.InteropServices.JavaScript;

/// <summary>
/// Counter state for the Durable Object scenarios. The state lives in this static field, i.e. inside the .NET
/// runtime of the isolate that hosts the Durable Object instance (DEC-41: one runtime per DO instance).
/// </summary>
public static partial class Counter
{
    private static long s_value;

    /// <summary>Increments the counter and returns the new value.</summary>
    [JSExport]
    public static double Increment() => ++s_value;

    /// <summary>Async increment: awaits a .NET timer first, so the continuation needs the host timer pump.</summary>
    [JSExport]
    public static async Task<double> IncrementAsync(int delayMs)
    {
        await Task.Delay(delayMs);
        return ++s_value;
    }

    /// <summary>Managed heap size in bytes (no collection), for the memory high-water report.</summary>
    [JSExport]
    public static double ManagedBytes() => GC.GetTotalMemory(false);
}
