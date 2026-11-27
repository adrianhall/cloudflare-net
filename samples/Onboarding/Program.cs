using Cloudflare.Workers;

var builder = WorkerApplication.CreateBuilder(args);

builder.Logging.SetMinimumLevel(LogLevel.Information);

builder.Build().Run();
