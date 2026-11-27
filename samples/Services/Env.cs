namespace ServicesApp;

/// <summary>
/// The environment of the Services Worker: one service binding to the Worker itself (a self binding: <c>cf dev</c> runs one Worker per project, and a Worker may bind itself).
/// Binding another Worker is the same declaration with that Worker's name.
/// </summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>This Worker, called through the platform's service-binding path.</summary>
    [ServiceBinding("services-worker")]
    public partial ServiceBinding Self { get; }
}
