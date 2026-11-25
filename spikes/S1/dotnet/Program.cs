using System.Runtime.InteropServices.JavaScript;

// The loader runs Main once; the Worker host then calls the JSExport below per request.
Console.WriteLine("HelloWorker: Main ran");

public static partial class Hello
{
    /// <summary>Returns a string computed in C#: runtime version plus a computed value.</summary>
    [JSExport]
    public static string Greet(string name)
    {
        long sum = 0;
        for (int i = 1; i <= 1000; i++) sum += (long)i * i;
        return $"Hello, {name}, from .NET {Environment.Version} ({System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier}); sum of squares 1..1000 = {sum}";
    }
}
