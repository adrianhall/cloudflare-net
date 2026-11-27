using CfNamespace;

namespace CfEnvNamespace;

public partial class Env
{
    /// <summary>The CfItem workflow.</summary>
    [WorkflowBinding]
    public partial WorkflowBinding<CfItem, CfInput, CfOutput> CfBinding { get; }
}
