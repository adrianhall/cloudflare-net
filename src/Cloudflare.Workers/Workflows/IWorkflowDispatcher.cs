using System.ComponentModel;

namespace Cloudflare.Workers.Workflows;

/// <summary>Constructs the workflows of the project; implemented by generated code and registered with <c>Entry.RegisterWorkflows</c>.</summary>
[EditorBrowsable(EditorBrowsableState.Never)]
public interface IWorkflowDispatcher
{
    /// <summary>Finds the type id of a workflow class.</summary>
    /// <param name="fullName">The full name of the class.</param>
    /// <returns>The type id, or -1.</returns>
    int FindWorkflowType(string fullName);

    /// <summary>Constructs a workflow.</summary>
    /// <param name="typeId">The type id.</param>
    /// <param name="env">The environment.</param>
    /// <returns>The workflow.</returns>
    WorkflowBase CreateWorkflow(int typeId, WorkerEnv env);
}
