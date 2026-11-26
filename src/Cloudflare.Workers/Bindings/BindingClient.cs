using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace Cloudflare.Workers.Bindings;

/// <summary>The error a KV, R2 or Queues operation reports. The message is the platform's; bound values are never part of it.</summary>
public sealed class BindingException : InvalidOperationException
{
    /// <summary>Initializes the exception.</summary>
    /// <param name="binding">The binding kind (<c>kv</c>, <c>r2</c> or <c>queue</c>).</param>
    /// <param name="message">The platform's message.</param>
    public BindingException(string binding, string message)
        : base($"{binding}: {message}")
    {
        Binding = binding;
    }

    /// <summary>Gets the binding kind.</summary>
    public string Binding { get; }
}

/// <summary>One answer of the host to a binding operation: a JSON head and optional raw bytes.</summary>
internal sealed class BindingResponse : IDisposable
{
    private readonly JsonDocument _head;

    internal BindingResponse(JsonDocument head, byte[] body)
    {
        _head = head;
        Body = body;
    }

    internal JsonElement Head => _head.RootElement;

    internal byte[] Body { get; }

    public void Dispose() => _head.Dispose();
}

/// <summary>
/// Calls the host for KV, R2 and Queues (one JSImport, <c>BindingStart</c>): the request is <c>u32 headLength | head JSON | body</c> and the host answers with a result
/// whose schema is the head JSON and whose bytes are the body. A host failure never rejects: it answers <c>{"error":"…"}</c>.
/// </summary>
internal static class BindingClient
{
    internal static async ValueTask<BindingResponse> CallAsync(int envHandle, string kind, string binding, string headJson, ReadOnlyMemory<byte> body, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested(); // the platform bindings cannot be aborted: cancellation is honoured only before dispatch
        var head = Encoding.UTF8.GetBytes(headJson);
        var request = new byte[4 + head.Length + body.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(request, (uint)head.Length);
        head.CopyTo(request.AsSpan(4));
        body.Span.CopyTo(request.AsSpan(4 + head.Length));
        var bridge = HostBridge.Current;
        int id;
        try
        {
            id = await bridge.BindingStartAsync(envHandle, kind, binding, request).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not OperationCanceledException and not BindingException)
        {
            throw new BindingException(kind, e.Message);
        }

        try
        {
            var response = new BindingResponse(JsonDocument.Parse(bridge.TakeSchema(id)), bridge.TakeBytes(id));
            if (response.Head.TryGetProperty("error", out var error))
            {
                var message = error.GetString() ?? "unknown error";
                response.Dispose();
                throw new BindingException(kind, message);
            }

            return response;
        }
        finally
        {
            bridge.ReleaseResult(id);
        }
    }

    /// <summary>Writes a JSON object with the writer callback and returns it as text.</summary>
    internal static string Head(Action<Utf8JsonWriter> write)
    {
        using var stream = new MemoryStream();
        using (var w = new Utf8JsonWriter(stream))
        {
            w.WriteStartObject();
            write(w);
            w.WriteEndObject();
        }

        return Encoding.UTF8.GetString(stream.ToArray());
    }
}
