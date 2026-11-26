using Xunit;

namespace Cloudflare.Workers.Tests;

public class ApplicationTests
{
    [Fact]
    public void Run_validates_that_the_generated_initializer_registered_the_dispatcher()
    {
        // This assembly has [CloudflareWorker] handlers, so its module initializer registered one.
        WorkerApplication.CreateBuilder([]).Build().Run();
    }
}
