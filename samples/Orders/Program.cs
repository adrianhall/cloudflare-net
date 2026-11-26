using Cloudflare.Workers;
using Orders;

var builder = WorkerApplication.CreateBuilder(args);

builder.Services.AddSingleton<IClock, SystemClock>();
builder.Services.AddScoped<OrderService>();
builder.Logging.SetMinimumLevel(LogLevel.Information);

builder.Build().Run();
