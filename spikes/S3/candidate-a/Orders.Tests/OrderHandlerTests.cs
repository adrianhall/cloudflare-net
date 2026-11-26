using Orders;
using Xunit;

namespace Orders.Tests;

public class OrderHandlerTests
{
    [Fact]
    public void Greet_names_the_caller_and_computes_in_csharp()
    {
        var text = OrderHandler.Greet("tests");
        Assert.StartsWith("Hello, tests, from .NET ", text);
        Assert.EndsWith("sum of squares 1..1000 = 333833500", text);
    }

    [Theory]
    [InlineData(2, 500, 1000)]
    [InlineData(10, 1000, 9000)] // 100.00 reaches the discount
    public void TotalCents_applies_the_discount_threshold(int quantity, long unitCents, long expected)
    {
        Assert.Equal(expected, OrderHandler.TotalCents([(quantity, unitCents)]));
    }

    [Fact]
    public void JSExport_method_is_a_plain_method_on_the_host()
    {
        Assert.StartsWith("Hello, host, from .NET ", Hello.Greet("host"));
    }

    [Fact]
    public void JSImport_method_throws_on_the_host()
    {
        // Documents what breaks when a test touches the JS bridge: there is no JS host under CoreCLR.
#pragma warning disable CA1416 // deliberate: this call proves the JS bridge throws on the host
        Assert.Throws<PlatformNotSupportedException>(() => Hello.HostUpper("x"));
#pragma warning restore CA1416
    }
}
