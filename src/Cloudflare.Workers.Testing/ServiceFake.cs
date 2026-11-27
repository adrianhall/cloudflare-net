using Cloudflare.Workers.Http;

namespace Cloudflare.Workers.Testing;

/// <summary>
/// A service binding fake: the Worker's <c>env.NAME.FetchAsync(...)</c> is answered by a handler, or by another Worker's <see cref="TestHost"/> (a second .NET Worker under test).
/// It records the requests it received.
/// </summary>
public sealed class ServiceFake
{
    private readonly Func<TestRequest, Task<TestResponse>> _handler;
    private readonly List<TestRequest> _requests = [];

    /// <summary>Creates a fake that answers with <paramref name="handler"/>.</summary>
    /// <param name="handler">Answers a request of the Worker under test.</param>
    public ServiceFake(Func<TestRequest, Task<TestResponse>> handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        _handler = handler;
    }

    /// <summary>Creates a fake that forwards every request to another Worker's test host.</summary>
    /// <param name="target">The host of the bound Worker.</param>
    /// <returns>The fake.</returns>
    public static ServiceFake To(TestHost target)
    {
        ArgumentNullException.ThrowIfNull(target);
        return new ServiceFake(target.InvokeAsync);
    }

    /// <summary>Creates a fake that always answers the same status and text.</summary>
    /// <param name="status">The status.</param>
    /// <param name="text">The body text.</param>
    /// <returns>The fake.</returns>
    public static ServiceFake Respond(int status, string text) => new(_ =>
    {
        var headers = new HeadersCollection();
        headers.Add("content-type", "text/plain");
        return Task.FromResult(new TestResponse(status, headers, System.Text.Encoding.UTF8.GetBytes(text)));
    });

    /// <summary>Gets the requests received so far, in order.</summary>
    public IReadOnlyList<TestRequest> Requests => _requests;

    internal Task<TestResponse> HandleAsync(TestRequest request)
    {
        _requests.Add(request);
        return _handler(request);
    }
}
