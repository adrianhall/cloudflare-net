using Cloudflare.Workers;
using Todo.Worker;

var builder = WorkerApplication.CreateBuilder(args);

builder.Services.AddScoped<TodoService>();
builder.Logging.SetMinimumLevel(LogLevel.Information);

builder.Build().Run();
