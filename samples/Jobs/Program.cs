using Cloudflare.Workers;
using Jobs;

var builder = WorkerApplication.CreateBuilder(args);

builder.Services.AddSingleton<IClock, SystemClock>();
builder.UseMiddleware<HeaderMiddleware>();
builder.UseWhen<AuditMiddleware>(ctx => ctx.IsHttp && ctx.Request!.Path.StartsWith("/kv", StringComparison.Ordinal));
builder.Logging.SetMinimumLevel(LogLevel.Information);

builder.Build().Run();
