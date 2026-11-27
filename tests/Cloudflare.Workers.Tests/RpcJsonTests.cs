using System.Text.Json;
using Cloudflare.Workers.D1;
using Cloudflare.Workers.DurableObjects;
using Xunit;

namespace Cloudflare.Workers.Tests;

/// <summary>UT-DO-RPC-JSON: the RPC envelope is read and written without System.Text.Json (IMP-58); its output must stay what the serializer would say.</summary>
[Trait("Suite", "UT-DO-RPC-JSON")]
public class RpcJsonTests
{
    [Theory]
    [InlineData("[]", 0)]
    [InlineData("  [ ]  ", 0)]
    [InlineData("[1]", 1)]
    [InlineData("[1,2,3]", 3)]
    [InlineData(" [ 1 , \"a,b]\" , [2,[3,4]] , {\"k\":\"]\",\"l\":[1,2]} , null , true ] ", 6)]
    [InlineData("[\"\\\"\",\"\\\\\"]", 2)]
    [InlineData("\"not an array\"", 0)]
    [InlineData("{}", 0)]
    public void RpcArgs_splits_the_top_level_elements_only(string json, int count)
    {
        Assert.Equal(count, RpcArgs.Parse(json).Count);
    }

    [Fact]
    public void RpcArgs_keeps_the_raw_text_of_every_element()
    {
        var args = RpcArgs.Parse(" [ 1 , \"a,b]\" , [2,[3,4]] , {\"k\":\"]\"} , null ] ");
        Assert.Equal(["1", "\"a,b]\"", "[2,[3,4]]", "{\"k\":\"]\"}", "null"], Enumerable.Range(0, args.Count).Select(args.Token));
    }

    [Theory]
    [InlineData("[1")]
    [InlineData("[1,")]
    public void RpcArgs_refuses_a_broken_array(string json)
    {
        Assert.Throws<FormatException>(() => RpcArgs.Parse(json));
    }

    [Fact]
    public void Primitives_are_read_from_the_arguments_with_the_default_when_the_array_is_shorter()
    {
        var args = RpcArgs.Parse("[7,\"x\",true,2.5,\"d1a5a8c2-6a31-4f6c-8f2b-0c8b2d2b7c11\",\"2026-11-26T12:30:45.123+00:00\",null,1e3,12.0]");
        Assert.Equal(7, RpcJson.Arg<int>(args, 0, 0));
        Assert.Equal("x", RpcJson.Arg<string>(args, 1, null!));
        Assert.True(RpcJson.Arg<bool>(args, 2, false));
        Assert.Equal(2.5, RpcJson.Arg<double>(args, 3, 0));
        Assert.Equal(Guid.Parse("d1a5a8c2-6a31-4f6c-8f2b-0c8b2d2b7c11"), RpcJson.Arg<Guid>(args, 4, default));
        Assert.Equal(new DateTimeOffset(2026, 11, 26, 12, 30, 45, 123, TimeSpan.Zero), RpcJson.Arg<DateTimeOffset>(args, 5, default));
        Assert.Null(RpcJson.Arg<int?>(args, 6, 5));
        Assert.Equal(1000, RpcJson.Arg<long>(args, 7, 0));
        Assert.Equal(12, RpcJson.Arg<short>(args, 8, 0));
        Assert.Equal(99, RpcJson.Arg<int>(args, 20, 99));
        Assert.Equal("fallback", RpcJson.Arg<string>(args, 20, "fallback"));
    }

    [Fact]
    public void A_garbled_element_survives_the_split_and_fails_when_it_is_read()
    {
        var args = RpcArgs.Parse("[1 2]");
        Assert.Equal(1, args.Count);
        Assert.Throws<FormatException>(() => RpcJson.Arg<int>(args, 0, 0));
    }

    [Theory]
    [InlineData("1.5")]
    [InlineData("\"7\"")]
    [InlineData("3000000000")]
    public void An_integer_argument_that_is_not_an_int_is_a_FormatException_or_overflow(string token)
    {
        Assert.ThrowsAny<Exception>(() => RpcJson.Read<int>(token));
    }

    [Theory]
    [InlineData("")]
    [InlineData("plain")]
    [InlineData("quote \" and backslash \\ and slash /")]
    [InlineData("tab\t newline\n return\r backspace\b formfeed\f")]
    [InlineData("control \u0001\u001f and separators \u2028\u2029")]
    [InlineData("unicode é ✓ 😀 <tag> & 'q'")]
    public void A_string_round_trips_and_means_the_same_to_a_JSON_parser(string text)
    {
        var json = RpcJson.Write(text);
        using (var document = JsonDocument.Parse(json)) Assert.Equal(text, document.RootElement.GetString());
        Assert.Equal(text, RpcJson.Read<string>(json));
        // What the serializer writes (it escapes more characters) means the same to the reader.
        Assert.Equal(text, RpcJson.Read<string>(Serialized(text)));
    }

    private static string Serialized(string text)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream)) writer.WriteStringValue(text);
        return System.Text.Encoding.UTF8.GetString(stream.ToArray());
    }

    [Fact]
    public void Numbers_and_the_other_primitives_are_written_as_JSON()
    {
        Assert.Equal("5", RpcJson.Write(5));
        Assert.Equal("-9007199254740991", RpcJson.Write(-9007199254740991L));
        Assert.Equal("0.1", RpcJson.Write(0.1));
        Assert.Equal("1E+21", RpcJson.Write(1e21));
        Assert.Equal("true", RpcJson.Write(true));
        Assert.Equal("null", RpcJson.Write<string?>(null));
        Assert.Equal("\"d1a5a8c2-6a31-4f6c-8f2b-0c8b2d2b7c11\"", RpcJson.Write(Guid.Parse("d1a5a8c2-6a31-4f6c-8f2b-0c8b2d2b7c11")));
        Assert.Throws<ArgumentException>(() => RpcJson.Write(double.NaN));
        Assert.Throws<ArgumentException>(() => RpcJson.Write(float.PositiveInfinity));
        var when = new DateTimeOffset(2026, 11, 26, 12, 30, 45, TimeSpan.FromHours(2));
        Assert.Equal(when, RpcJson.Read<DateTimeOffset>(RpcJson.Write(when)));
    }

    [Fact]
    public void The_D1_request_is_valid_JSON_with_the_same_shape_the_writer_produced()
    {
        var request = D1Client.WriteRequest("all", [("SELECT ?1, ?2, ?3, ?4, ?5 -- \"quoted\" \\ é\n", [D1Value.Null, 42L, 1.5, "te\"xt\n✓", new byte[] { 1, 2, 255 }])]);
        using var document = JsonDocument.Parse(request);
        var root = document.RootElement;
        Assert.Equal("all", root.GetProperty("op").GetString());
        var statement = root.GetProperty("statements")[0];
        Assert.Equal("SELECT ?1, ?2, ?3, ?4, ?5 -- \"quoted\" \\ é\n", statement.GetProperty("sql").GetString());
        var values = statement.GetProperty("params");
        Assert.Equal(JsonValueKind.Null, values[0].ValueKind);
        Assert.Equal(42, values[1].GetInt64());
        Assert.Equal(1.5, values[2].GetDouble());
        Assert.Equal("te\"xt\n✓", values[3].GetString());
        Assert.Equal(Convert.ToBase64String([1, 2, 255]), values[4].GetProperty("$b").GetString());

        using var exec = JsonDocument.Parse(D1Client.WriteRequest("exec", [], "CREATE TABLE t(a)"));
        Assert.Equal("exec", exec.RootElement.GetProperty("op").GetString());
        Assert.Equal("CREATE TABLE t(a)", exec.RootElement.GetProperty("sql").GetString());

        using var two = JsonDocument.Parse(D1Client.WriteRequest("batch", [("A", []), ("B", [1L])]));
        Assert.Equal(2, two.RootElement.GetProperty("statements").GetArrayLength());
    }

    // The text is built in the test: a test framework replaces a lone surrogate in theory data with U+FFFD before the test sees it.
    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(2)]
    [InlineData(3)]
    public void A_lone_surrogate_is_refused_not_replaced_in_the_envelope_and_in_the_D1_request(int which)
    {
        var text = which switch
        {
            0 => new string((char)0xD800, 1),
            1 => new string((char)0xDC00, 1),
            2 => "before " + (char)0xD83D + " after",
            _ => new string([(char)0xDE00, (char)0xD83D]),
        };
        Assert.Throws<ArgumentException>(() => RpcJson.Quote(text));
        Assert.Throws<ArgumentException>(() => RpcJson.Write(text));
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("all", [("SELECT ?1", [text])]));
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("all", [("SELECT '" + text + "'", [])]));
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("exec", [], "SELECT '" + text + "'"));
    }

    [Fact]
    public void A_valid_surrogate_pair_is_written_as_it_is()
    {
        var text = "grin \ud83d\ude00 end";
        Assert.Equal("\"" + text + "\"", RpcJson.Quote(text));
        Assert.Equal(text, RpcJson.Read<string>(RpcJson.Quote(text)));
        using var document = JsonDocument.Parse(D1Client.WriteRequest("all", [("SELECT ?1", [text])]));
        Assert.Equal(text, document.RootElement.GetProperty("statements")[0].GetProperty("params")[0].GetString());
    }

    [Theory]
    [InlineData(9007199254740992L)]
    [InlineData(9007199254740993L)]
    [InlineData(long.MaxValue)]
    [InlineData(long.MinValue)]
    [InlineData(-9007199254740993L)]
    public void A_long_beyond_2_to_the_53_keeps_its_exact_digits_between_two_dotnet_sides(long value)
    {
        var json = RpcJson.Write(value);
        Assert.Equal(value.ToString(System.Globalization.CultureInfo.InvariantCulture), json);
        Assert.Equal(value, RpcJson.Read<long>(json));
        Assert.Equal(value, RpcJson.Arg<long>(RpcArgs.Parse("[" + json + "]"), 0, 0));
    }

    [Fact]
    public void A_long_beyond_2_to_the_53_that_a_JavaScript_caller_sent_arrives_rounded_so_the_envelope_cannot_know()
    {
        // JSON.stringify(9007199254740993) in JavaScript is "9007199254740992": the digits that arrive are the rounded ones (DEC-27); the envelope reads what it is given.
        Assert.Equal(9007199254740992L, RpcJson.Read<long>("9007199254740992"));
        Assert.Equal(9007199254740992L, RpcJson.Read<long>("9.007199254740992e15"));
        Assert.Throws<FormatException>(() => RpcJson.Read<long>("1e19"));
    }

    [Fact]
    public void D1Client_refuses_NaN_and_infinity_as_bound_values()
    {
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("all", [("SELECT ?1", [double.NaN])]));
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("all", [("SELECT ?1", [double.PositiveInfinity])]));
        Assert.Throws<ArgumentException>(() => D1Client.WriteRequest("all", [("SELECT ?1", [double.NegativeInfinity])]));
        using var document = JsonDocument.Parse(D1Client.WriteRequest("all", [("SELECT ?1", [double.MaxValue])]));
        Assert.Equal(double.MaxValue, document.RootElement.GetProperty("statements")[0].GetProperty("params")[0].GetDouble());
    }

    [Theory]
    [InlineData("NaN")]
    [InlineData("nan")]
    [InlineData("Infinity")]
    [InlineData("-Infinity")]
    [InlineData("+1")]
    [InlineData("-")]
    [InlineData(".5")]
    [InlineData("")]
    public void Read_refuses_tokens_that_are_not_JSON_numbers_whatever_the_number_parser_would_accept(string token)
    {
        Assert.ThrowsAny<FormatException>(() => RpcJson.Read<double>(token));
        Assert.ThrowsAny<FormatException>(() => RpcJson.Read<float>(token));
        Assert.ThrowsAny<FormatException>(() => RpcJson.Read<int>(token));
    }

    [Theory]
    [InlineData("0", 0d)]
    [InlineData("-0.5", -0.5)]
    [InlineData("1.5e3", 1500d)]
    [InlineData("1E-2", 0.01)]
    public void Read_accepts_JSON_numbers(string token, double expected)
    {
        Assert.Equal(expected, RpcJson.Read<double>(token));
    }
}
