using Cloudflare.Workers;
using Cloudflare.Workers.Testing;
using CfApp.Worker;

namespace CfApp.Tests;

/// <summary>The Worker's environment on the test kit's fakes: the generated dispatcher, DI and JSON run on CoreCLR, no workerd needed.</summary>
internal static class Fixture
{
    internal static TestHost Create()
    {
        var env = TestEnv.Create();
//#if (durableObjects)
        env = env.WithDurableObject<CfApp.Worker.DurableObjects.Counter>("COUNTERS");
//#endif
//#if (workflow)
        env = env.WithWorkflow<CfApp.Worker.Workflows.OrderWorkflow>("FULFILMENT", new WorkflowSimulator());
//#endif
//#if (d1)
        var db = new D1Fake();
        db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        env = env.WithD1("DB", db);
//#endif
        return TestHost.Create<Env>(env);
    }
}
