namespace Cloudflare.Workers.Internal;

/// <summary>
/// The call-lock token of the invocation that is running managed code (DEC-73). The host passes it to every asynchronous entry that holds the per-isolate lock; it flows
/// with the async context, so an outbound import that can park the lock holder (a Durable Object call) can prove which invocation it belongs to. An invocation without the
/// lock (a synchronous handler, work that continues after the lock was released) still carries the token it started with, and the host refuses to park for a token that is
/// not the current holder's.
/// </summary>
internal static class InvocationToken
{
    private static readonly AsyncLocal<string?> s_current = new();

    /// <summary>Gets the token of the current invocation, or <see langword="null"/> when it holds no lock.</summary>
    internal static string? Current => s_current.Value;

    /// <summary>Sets the token for the current async flow; call it first thing in an <c>async</c> entry so the value does not leak to the caller.</summary>
    /// <param name="token">The token, or <see langword="null"/>.</param>
    internal static void Set(string? token) => s_current.Value = token;
}
