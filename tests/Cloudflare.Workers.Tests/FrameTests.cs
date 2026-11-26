using System.Buffers.Binary;
using System.Text;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Trait("Suite", "CT-FRAME")]
public class FrameTests
{
    [Fact]
    public void Request_frames_round_trip_including_utf8_and_empty_bodies()
    {
        var headers = new HeadersCollection();
        headers.Add("x-a", "value: with colon");
        headers.Add("x-b", "ü ✓ 😀");
        var body = Encoding.UTF8.GetBytes("ünïcödé 😀");
        var decoded = FrameCodec.DecodeRequest(FrameCodec.EncodeRequest("POST", "https://h.test/ü?q=1", headers, body));
        Assert.Equal("POST", decoded.Method);
        Assert.Equal("https://h.test/ü?q=1", decoded.Url);
        Assert.Equal("value: with colon", decoded.Headers["x-a"]);
        Assert.Equal("ü ✓ 😀", decoded.Headers["x-b"]);
        Assert.Equal(body, decoded.Body);
        Assert.Empty(FrameCodec.DecodeRequest(FrameCodec.EncodeRequest("GET", "https://h.test/", new HeadersCollection(), [])).Body);
    }

    [Fact]
    public void Response_frames_round_trip_and_repeat_headers()
    {
        var headers = new HeadersCollection();
        headers.Add("set-cookie", "a=1");
        headers.Add("set-cookie", "b=2");
        var decoded = FrameCodec.DecodeResponse(FrameCodec.EncodeResponse(201, headers, [1, 2, 3]));
        Assert.Equal(201, decoded.Status);
        Assert.Equal(["a=1", "b=2"], decoded.Headers.GetValues("set-cookie"));
        Assert.Equal([1, 2, 3], decoded.Body);
    }

    [Fact]
    public void Large_bodies_survive()
    {
        var body = new byte[3 * 1024 * 1024];
        new Random(7).NextBytes(body);
        Assert.Equal(body, FrameCodec.DecodeResponse(FrameCodec.EncodeResponse(200, new HeadersCollection(), body)).Body);
    }

    [Fact]
    public void The_preamble_layout_is_version_kind_flags_headlen_little_endian()
    {
        var frame = FrameCodec.EncodeResponse(200, new HeadersCollection(), [9]);
        Assert.Equal(1, frame[0]);
        Assert.Equal(2, frame[1]);
        Assert.Equal(0, BinaryPrimitives.ReadUInt16LittleEndian(frame.AsSpan(2)));
        var headLength = BinaryPrimitives.ReadUInt32LittleEndian(frame.AsSpan(4));
        Assert.Equal("200\n0", Encoding.UTF8.GetString(frame, 8, (int)headLength));
        Assert.Equal(9, frame[^1]);
    }

    [Theory]
    [InlineData(new byte[] { })]
    [InlineData(new byte[] { 1, 1, 0, 0, 0 })]
    [InlineData(new byte[] { 2, 1, 0, 0, 0, 0, 0, 0 })]
    [InlineData(new byte[] { 1, 2, 0, 0, 0, 0, 0, 0 })]
    [InlineData(new byte[] { 1, 1, 0, 0, 255, 255, 255, 127 })]
    public void Malformed_frames_throw_format_exceptions(byte[] frame) => Assert.Throws<FormatException>(() => FrameCodec.DecodeRequest(frame));

    [Fact]
    public void A_header_record_without_a_colon_is_rejected()
    {
        var head = Encoding.UTF8.GetBytes("GET\nhttps://h.test/\n1\nbroken");
        var frame = new byte[8 + head.Length];
        frame[0] = 1;
        frame[1] = 1;
        BinaryPrimitives.WriteUInt32LittleEndian(frame.AsSpan(4), (uint)head.Length);
        head.CopyTo(frame, 8);
        Assert.Throws<FormatException>(() => FrameCodec.DecodeRequest(frame));
    }
}
