using CfNamespace;

namespace CfEnvNamespace;

public partial class Env
{
    /// <summary>The CfItem objects, one per name.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<CfItem> CfBinding { get; }
}
