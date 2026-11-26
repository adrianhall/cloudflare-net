using System.Buffers.Binary;
using System.Globalization;
using System.Text;
using Cloudflare.Workers.Http;

namespace Cloudflare.Workers.Internal;

/// <summary>The kind byte of a frame (spec §6.3).</summary>
internal enum FrameKind : byte
{
    /// <summary>An HTTP request from the host.</summary>
    HttpRequest = 1,

    /// <summary>An HTTP response (to the host, or from a host <c>fetch</c>).</summary>
    HttpResponse = 2,

    /// <summary>An error: head is <c>name\nmessage\nstack</c>.</summary>
    Error = 3,
}

/// <summary>A decoded HTTP request frame.</summary>
internal sealed record HttpRequestFrame(string Method, string Url, HeadersCollection Headers, byte[] Body);

/// <summary>A decoded HTTP response frame.</summary>
internal sealed record HttpResponseFrame(int Status, HeadersCollection Headers, byte[] Body);

/// <summary>Encoder and decoder of the framed byte format that crosses the JS/.NET boundary (spec §6.3).</summary>
/// <remarks>
/// <c>Frame := u8 version | u8 kind | u16 flags | u32 headLen | head[headLen] | body</c>, little-endian. The head is UTF-8 text with
/// newline-separated records; a header record is <c>name:value</c> split at the first colon.
/// </remarks>
internal static class FrameCodec
{
    internal const byte Version = 1;
    internal const int PreambleLength = 8;

    internal static byte[] EncodeRequest(string method, string url, HeadersCollection headers, ReadOnlySpan<byte> body) =>
        Encode(FrameKind.HttpRequest, $"{method}\n{url}\n{headers.Count.ToString(CultureInfo.InvariantCulture)}{HeaderLines(headers)}", body);

    internal static byte[] EncodeResponse(int status, HeadersCollection headers, ReadOnlySpan<byte> body) =>
        Encode(FrameKind.HttpResponse, $"{status.ToString(CultureInfo.InvariantCulture)}\n{headers.Count.ToString(CultureInfo.InvariantCulture)}{HeaderLines(headers)}", body);

    internal static HttpRequestFrame DecodeRequest(ReadOnlySpan<byte> frame)
    {
        var head = Split(frame, FrameKind.HttpRequest, out var body);
        var reader = new HeadReader(head);
        var method = reader.Next();
        var url = reader.Next();
        var headers = ReadHeaders(ref reader);
        return new HttpRequestFrame(method, url, headers, body.ToArray());
    }

    internal static HttpResponseFrame DecodeResponse(ReadOnlySpan<byte> frame)
    {
        var head = Split(frame, FrameKind.HttpResponse, out var body);
        var reader = new HeadReader(head);
        var status = int.Parse(reader.Next(), NumberStyles.None, CultureInfo.InvariantCulture);
        var headers = ReadHeaders(ref reader);
        return new HttpResponseFrame(status, headers, body.ToArray());
    }

    private static byte[] Encode(FrameKind kind, string head, ReadOnlySpan<byte> body)
    {
        var headBytes = Encoding.UTF8.GetBytes(head);
        var frame = new byte[PreambleLength + headBytes.Length + body.Length];
        frame[0] = Version;
        frame[1] = (byte)kind;
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(2), 0);
        BinaryPrimitives.WriteUInt32LittleEndian(frame.AsSpan(4), (uint)headBytes.Length);
        headBytes.CopyTo(frame.AsSpan(PreambleLength));
        body.CopyTo(frame.AsSpan(PreambleLength + headBytes.Length));
        return frame;
    }

    private static string HeaderLines(HeadersCollection headers)
    {
        if (headers.Count == 0) return string.Empty;
        var sb = new StringBuilder();
        foreach (var header in headers) sb.Append('\n').Append(header.Key).Append(':').Append(header.Value);
        return sb.ToString();
    }

    private static string Split(ReadOnlySpan<byte> frame, FrameKind expected, out ReadOnlySpan<byte> body)
    {
        if (frame.Length < PreambleLength) throw new FormatException("Frame is shorter than its 8-byte preamble.");
        if (frame[0] != Version) throw new FormatException($"Unsupported frame version {frame[0]}.");
        if (frame[1] != (byte)expected) throw new FormatException($"Expected frame kind {expected} but found {frame[1]}.");
        var headLength = BinaryPrimitives.ReadUInt32LittleEndian(frame[4..]);
        if (headLength > frame.Length - PreambleLength) throw new FormatException("Frame head length exceeds the frame.");
        var head = Encoding.UTF8.GetString(frame.Slice(PreambleLength, (int)headLength));
        body = frame[(PreambleLength + (int)headLength)..];
        return head;
    }

    private static HeadersCollection ReadHeaders(ref HeadReader reader)
    {
        var count = int.Parse(reader.Next(), NumberStyles.None, CultureInfo.InvariantCulture);
        var headers = new HeadersCollection();
        for (var i = 0; i < count; i++)
        {
            var line = reader.Next();
            var colon = line.IndexOf(':');
            if (colon <= 0) throw new FormatException("Malformed header record in frame head.");
            headers.Add(line[..colon], line[(colon + 1)..]);
        }

        return headers;
    }

    private ref struct HeadReader(string head)
    {
        private readonly string _head = head;
        private int _position;

        internal string Next()
        {
            if (_position > _head.Length) throw new FormatException("Frame head ended early.");
            var end = _head.IndexOf('\n', _position);
            string line;
            if (end < 0)
            {
                line = _head[_position..];
                _position = _head.Length + 1;
            }
            else
            {
                line = _head[_position..end];
                _position = end + 1;
            }

            return line;
        }
    }
}
