using System.Runtime.InteropServices.JavaScript;
using Orders;

// Entry point: the loader runs Main once; the host then calls the [JSExport] methods below.
// Nothing here uses System.Console (it would ship ~27 KB, see S1 section 4f).

/// <summary>JS-facing glue. Kept thin: all logic is in <see cref="OrderHandler"/>.</summary>
public static partial class Hello
{
    [JSExport]
    public static string Greet(string name) => OrderHandler.Greet(name);

    /// <summary>Implemented by the host (module "cfw"). Exists on the host build too, but throws there.</summary>
    [JSImport("hostUpper", "cfw")]
    public static partial string HostUpper(string text);
}

/// <summary>Entry point. The loader runs Main once at start-up; there is nothing to do, the host calls the exports.</summary>
internal static class Program
{
    private static void Main()
    {
    }
}
