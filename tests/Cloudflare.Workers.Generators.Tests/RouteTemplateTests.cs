using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

public class RouteTemplateTests
{
    [Theory]
    [InlineData("", 0)]
    [InlineData("/", 0)]
    [InlineData("a/b/", 2)]
    [InlineData("/a/{x}/c", 3)]
    public void Segment_counts(string template, int count)
    {
        Assert.True(RouteTemplate.TryParse(template, out var segments, out _));
        Assert.Equal(count, segments.Length);
    }

    [Fact]
    public void Constraints_optional_and_catch_all_parse()
    {
        Assert.True(RouteTemplate.TryParse("x/{id:int:minlength(2)?}", out var s, out _));
        Assert.Equal("int", s[1].TypeConstraint);
        Assert.True(s[1].Optional);
        Assert.Contains(s[1].Constraints, c => c.Name == "minlength" && c.Argument == 2);
        Assert.True(RouteTemplate.TryParse("f/{*rest}", out var c, out _));
        Assert.Equal(SegmentKind.CatchAll, c[1].Kind);
    }

    [Fact]
    public void Specificity_orders_literal_first()
    {
        RouteTemplate.TryParse("a/special", out var lit, out _);
        RouteTemplate.TryParse("a/{n:int}", out var typed, out _);
        RouteTemplate.TryParse("a/{x}", out var plain, out _);
        RouteTemplate.TryParse("a/{*rest}", out var all, out _);
        Assert.True(Compare(lit, typed) < 0 && Compare(typed, plain) < 0 && Compare(plain, all) < 0);
    }

    private static int Compare(SegmentSpec[] a, SegmentSpec[] b)
    {
        var ka = RouteTemplate.Specificity(a);
        var kb = RouteTemplate.Specificity(b);
        for (var i = 0; i < Math.Min(ka.Length, kb.Length); i++)
        {
            if (ka[i] != kb[i]) return ka[i].CompareTo(kb[i]);
        }

        return 0;
    }
}
