namespace Cloudflare.Workers;

/// <summary>Names one handler method. The method must have exactly one trigger parameter, such as <see cref="HttpRouteAttribute"/>.</summary>
/// <param name="name">The handler name, used in the generated manifest and in diagnostics.</param>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class CloudflareWorkerAttribute(string name) : Attribute
{
    /// <summary>Gets the handler name.</summary>
    public string Name { get; } = name;
}

/// <summary>Marks the request parameter of an HTTP handler and gives its method and route template. Stack several for several methods or routes.</summary>
/// <param name="method">The HTTP method in upper case, for example <c>GET</c>.</param>
/// <param name="route">The route template, for example <c>orders/{id:int}</c>.</param>
[AttributeUsage(AttributeTargets.Parameter, AllowMultiple = true)]
public sealed class HttpRouteAttribute(string method, string route) : Attribute
{
    /// <summary>Gets the HTTP method.</summary>
    public string Method { get; } = method;

    /// <summary>Gets the route template.</summary>
    public string Route { get; } = route;
}
