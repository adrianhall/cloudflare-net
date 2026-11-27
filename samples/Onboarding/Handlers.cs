using System.Net;

namespace OnboardingApp;

/// <summary>The HTTP side of the Onboarding Worker: create an instance, read its status, send the approval, and a plain async route to interleave with the workflow.</summary>
public class OnboardingHandlers(Env env)
{
    private static string? s_isolate;
    private static int s_requests;

    /// <summary>POST /onboard?id=: creates an instance from the JSON input.</summary>
    [CloudflareWorker("Start")]
    public async Task<WorkerResponse> Start([HttpRoute("POST", "onboard")] WorkerRequest req)
    {
        var input = await req.ReadFromJsonAsync<OnboardingInput>() ?? throw new InvalidOperationException("The body is not an OnboardingInput.");
        var instance = await env.Onboarding.CreateAsync(input, req.Query["id"]);
        var res = req.CreateResponse(HttpStatusCode.Created);
        res.WriteAsJson(new Created(instance.Id));
        return res;
    }

    /// <summary>GET /onboard/{id}: the status of the instance.</summary>
    [CloudflareWorker("Status")]
    public async Task<WorkerResponse> Status([HttpRoute("GET", "onboard/{id}")] WorkerRequest req, string id)
    {
        var status = await (await env.Onboarding.GetAsync(id)).StatusAsync();
        var res = req.CreateResponse();
        res.Headers.Set("x-isolate", Identify());
        res.WriteAsJson(new OnboardingStatus(status.State.ToString(), status.Output, status.ErrorName, status.ErrorMessage));
        return res;
    }

    /// <summary>POST /onboard/{id}/approve?approved=true&amp;by=: sends the approval event.</summary>
    [CloudflareWorker("Approve")]
    public async Task<WorkerResponse> Approve([HttpRoute("POST", "onboard/{id}/approve")] WorkerRequest req, string id)
    {
        var instance = await env.Onboarding.GetAsync(id);
        await instance.SendEventAsync("approval", new Approval(req.Query["approved"] != "false", req.Query["by"] ?? "ada"));
        return req.CreateResponse(HttpStatusCode.Accepted);
    }

    /// <summary>POST /onboard/{id}/terminate: terminates the instance.</summary>
    [CloudflareWorker("Terminate")]
    public async Task<WorkerResponse> Terminate([HttpRoute("POST", "onboard/{id}/terminate")] WorkerRequest req, string id)
    {
        await (await env.Onboarding.GetAsync(id)).TerminateAsync();
        return req.CreateResponse(HttpStatusCode.Accepted);
    }

    /// <summary>GET /plain/{ms}: a plain asynchronous request, used to interleave with workflow runs.</summary>
    [CloudflareWorker("Plain")]
    public async Task<WorkerResponse> Plain([HttpRoute("GET", "plain/{ms:int}")] WorkerRequest req, int ms)
    {
        await Task.Delay(ms);
        var res = req.CreateResponse();
        res.Headers.Set("x-isolate", Identify());
        res.WriteString($"plain {ms}");
        return res;
    }

    private static string Identify()
    {
        s_isolate ??= Guid.NewGuid().ToString("N")[..8];
        _ = ++s_requests;
        return s_isolate;
    }
}
