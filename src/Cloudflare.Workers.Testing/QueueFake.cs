using System.Text;
using System.Text.Json;

namespace Cloudflare.Workers.Testing;

/// <summary>A message a Worker sent to a <see cref="QueueFake"/>.</summary>
/// <param name="BodyJson">The body as JSON text.</param>
/// <param name="Delay">The requested delay, if any.</param>
public sealed record SentMessage(string BodyJson, TimeSpan? Delay);

/// <summary>A queue producer fake: it records what the Worker sent (the client-side limits are enforced by the library before the host is called).</summary>
public sealed class QueueFake
{
    private readonly List<SentMessage> _sent = [];

    /// <summary>Gets the messages sent so far, in order.</summary>
    public IReadOnlyList<SentMessage> Sent => _sent;

    /// <summary>Gets how many <c>send</c> or <c>sendBatch</c> calls reached the host.</summary>
    public int Calls { get; private set; }

    internal (string Head, byte[] Body) Handle(JsonElement head, byte[] body)
    {
        Calls++;
        TimeSpan? delay = head.TryGetProperty("delaySeconds", out var d) ? TimeSpan.FromSeconds(d.GetInt64()) : null;
        switch (head.GetProperty("op").GetString())
        {
            case "send":
                _sent.Add(new SentMessage(Encoding.UTF8.GetString(body), delay));
                break;
            case "sendBatch":
                var offset = 0;
                foreach (var length in head.GetProperty("lengths").EnumerateArray().Select(x => x.GetInt32()))
                {
                    _sent.Add(new SentMessage(Encoding.UTF8.GetString(body, offset, length), delay));
                    offset += length;
                }

                break;
            default:
                throw new InvalidOperationException("Unknown queue operation.");
        }

        return ("{\"ok\":true}", []);
    }
}
