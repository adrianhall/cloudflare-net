using System.Net;

namespace Cloudflare.Workers.Internal;

/// <summary>The only response implementation: everything lives in <see cref="WorkerResponse"/>.</summary>
internal sealed class BufferedWorkerResponse(HttpStatusCode status) : WorkerResponse(status);
