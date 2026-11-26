using System.Globalization;
using System.Text;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Logging;

/// <summary>Severity of a log entry.</summary>
public enum LogLevel
{
    /// <summary>Very detailed diagnostics.</summary>
    Trace,

    /// <summary>Diagnostics for development.</summary>
    Debug,

    /// <summary>Normal operation.</summary>
    Information,

    /// <summary>Something unexpected that the Worker handled.</summary>
    Warning,

    /// <summary>A failure of the current operation.</summary>
    Error,

    /// <summary>A failure that needs attention at once.</summary>
    Critical,

    /// <summary>Disables logging when used as the minimum level.</summary>
    None,
}

/// <summary>Identifies a kind of log event.</summary>
/// <param name="Id">The numeric id.</param>
/// <param name="Name">An optional name.</param>
public readonly record struct EventId(int Id, string? Name = null)
{
    /// <summary>Converts an id to an <see cref="EventId"/>.</summary>
    /// <param name="id">The numeric id.</param>
    public static implicit operator EventId(int id) => new(id);
}

/// <summary>The logger of the framework: <c>ILogger</c>-shaped, writing through the host's <c>console</c> without <c>System.Console</c> (spec §7.7).</summary>
public interface ILogger
{
    /// <summary>Tests whether a level is written.</summary>
    /// <param name="level">The level.</param>
    /// <returns><see langword="true"/> when entries of that level are written.</returns>
    bool IsEnabled(LogLevel level);

    /// <summary>Writes an entry.</summary>
    /// <param name="level">The level.</param>
    /// <param name="id">The event id.</param>
    /// <param name="exception">An exception to attach, or <see langword="null"/>.</param>
    /// <param name="template">A message template with named holes, for example <c>Saying hello to {Name}</c>.</param>
    /// <param name="args">The values of the holes, in order.</param>
    void Log(LogLevel level, EventId id, Exception? exception, string template, ReadOnlySpan<object?> args);

    /// <summary>Adds a named value to every entry written until the scope is disposed.</summary>
    /// <param name="name">The scope name.</param>
    /// <param name="value">The scope value.</param>
    /// <returns>A handle that ends the scope, or <see langword="null"/> for a logger without scopes.</returns>
    IDisposable? BeginScope(string name, object? value);
}

/// <summary>A logger whose category is the full name of <typeparamref name="T"/>.</summary>
/// <typeparam name="T">The type that logs.</typeparam>
public interface ILogger<out T> : ILogger
{
}

/// <summary>Convenience methods over <see cref="ILogger"/>.</summary>
public static class LoggerExtensions
{
    /// <summary>Logs at <see cref="LogLevel.Trace"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogTrace(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Trace, default, null, template, args);

    /// <summary>Logs at <see cref="LogLevel.Debug"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogDebug(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Debug, default, null, template, args);

    /// <summary>Logs at <see cref="LogLevel.Information"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogInformation(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Information, default, null, template, args);

    /// <summary>Logs at <see cref="LogLevel.Warning"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogWarning(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Warning, default, null, template, args);

    /// <summary>Logs at <see cref="LogLevel.Error"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogError(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Error, default, null, template, args);

    /// <summary>Logs an exception at <see cref="LogLevel.Error"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="exception">The exception.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogError(this ILogger logger, Exception exception, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Error, default, exception, template, args);

    /// <summary>Logs at <see cref="LogLevel.Critical"/>.</summary>
    /// <param name="logger">The logger.</param>
    /// <param name="template">The message template.</param>
    /// <param name="args">The hole values.</param>
    public static void LogCritical(this ILogger logger, string template, params ReadOnlySpan<object?> args) => logger.Log(LogLevel.Critical, default, null, template, args);
}

/// <summary>Logging options of the application (<c>builder.Logging</c>).</summary>
public sealed class LoggingOptions
{
    internal LoggingOptions()
    {
    }

    /// <summary>Sets the lowest level that is written. The default is <see cref="LogLevel.Information"/>.</summary>
    /// <param name="level">The minimum level.</param>
    /// <returns>These options.</returns>
    public LoggingOptions SetMinimumLevel(LogLevel level)
    {
        LoggerSettings.MinimumLevel = level;
        return this;
    }
}

/// <summary>Process-wide logging settings.</summary>
internal static class LoggerSettings
{
    internal static LogLevel MinimumLevel { get; set; } = LogLevel.Information;
}

/// <summary>The logger implementation. Public (hidden) so generated code can construct <see cref="Logger{T}"/>.</summary>
[System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
public class Logger : ILogger
{
    private readonly string _category;
    private readonly WorkerContext? _context;

    /// <summary>Initializes a logger.</summary>
    /// <param name="category">The category (usually a type name).</param>
    /// <param name="context">The invocation the logger belongs to, or <see langword="null"/> for a singleton service.</param>
    public Logger(string category, WorkerContext? context)
    {
        _category = category;
        _context = context;
    }

    /// <inheritdoc/>
    public bool IsEnabled(LogLevel level) => level != LogLevel.None && level >= LoggerSettings.MinimumLevel;

    /// <inheritdoc/>
    public IDisposable? BeginScope(string name, object? value) => _context?.BeginScope(name, value);

    /// <inheritdoc/>
    public void Log(LogLevel level, EventId id, Exception? exception, string template, ReadOnlySpan<object?> args)
    {
        if (!IsEnabled(level)) return;
        HostBridge.Current.Log(level, LogFormatter.Format(level, id, exception, template, args, _category, _context));
    }
}

/// <inheritdoc cref="ILogger{T}"/>
[System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
public sealed class Logger<T> : Logger, ILogger<T>
{
    /// <summary>Initializes a logger for <typeparamref name="T"/>.</summary>
    /// <param name="context">The invocation, or <see langword="null"/> for a singleton service.</param>
    public Logger(WorkerContext? context)
        : base(typeof(T).FullName ?? typeof(T).Name, context)
    {
    }
}

/// <summary>Turns a template and its arguments into the one-line JSON entry (spec §7.7). Hand-written so logging does not pull in System.Text.Json.</summary>
internal static class LogFormatter
{
    internal static string LevelName(LogLevel level) => level switch
    {
        LogLevel.Trace => "trace",
        LogLevel.Debug => "debug",
        LogLevel.Information => "info",
        LogLevel.Warning => "warn",
        LogLevel.Error => "error",
        LogLevel.Critical => "critical",
        _ => "none",
    };

    internal static string Format(LogLevel level, EventId id, Exception? exception, string template, ReadOnlySpan<object?> args, string category, WorkerContext? context)
    {
        var message = new StringBuilder(template.Length + 16);
        var names = new List<string>();
        var values = new List<object?>();
        RenderTemplate(template, args, message, names, values);

        var json = new StringBuilder(128);
        json.Append("{\"level\":").Append(Quote(LevelName(level)));
        json.Append(",\"msg\":").Append(Quote(message.ToString()));
        json.Append(",\"category\":").Append(Quote(category));
        if (context is not null)
        {
            json.Append(",\"invocation\":").Append(Quote(context.InvocationId));
            if (context.HandlerName is { } handler) json.Append(",\"handler\":").Append(Quote(handler));
        }

        if (id.Id != 0 || id.Name is not null)
        {
            json.Append(",\"event\":{\"id\":").Append(id.Id.ToString(CultureInfo.InvariantCulture));
            if (id.Name is not null) json.Append(",\"name\":").Append(Quote(id.Name));
            json.Append('}');
        }

        if (names.Count > 0)
        {
            json.Append(",\"props\":{");
            for (var i = 0; i < names.Count; i++)
            {
                if (i > 0) json.Append(',');
                json.Append(Quote(names[i])).Append(':');
                AppendValue(json, values[i]);
            }

            json.Append('}');
        }

        if (context is not null && context.Scopes.Count > 0)
        {
            json.Append(",\"scope\":{");
            for (var i = 0; i < context.Scopes.Count; i++)
            {
                if (i > 0) json.Append(',');
                json.Append(Quote(context.Scopes[i].Name)).Append(':');
                AppendValue(json, context.Scopes[i].Value);
            }

            json.Append('}');
        }

        if (exception is not null)
        {
            json.Append(",\"exception\":{\"type\":").Append(Quote(exception.GetType().FullName ?? exception.GetType().Name));
            json.Append(",\"message\":").Append(Quote(exception.Message));
            json.Append(",\"stack\":").Append(Quote(exception.StackTrace ?? string.Empty)).Append('}');
        }

        return json.Append('}').ToString();
    }

    /// <summary>Replaces <c>{Name}</c> holes (with optional <c>:format</c> or <c>,alignment</c>) by the arguments in order; <c>{{</c> and <c>}}</c> are literal braces.</summary>
    internal static void RenderTemplate(string template, ReadOnlySpan<object?> args, StringBuilder message, List<string> names, List<object?> values)
    {
        var arg = 0;
        for (var i = 0; i < template.Length; i++)
        {
            var c = template[i];
            if (c == '{')
            {
                if (i + 1 < template.Length && template[i + 1] == '{')
                {
                    message.Append('{');
                    i++;
                    continue;
                }

                var close = template.IndexOf('}', i + 1);
                if (close < 0)
                {
                    message.Append(template, i, template.Length - i);
                    break;
                }

                var hole = template.Substring(i + 1, close - i - 1);
                var cut = hole.IndexOfAny([':', ',']);
                var name = cut < 0 ? hole : hole.Substring(0, cut);
                var format = cut >= 0 && hole[cut] == ':' ? hole.Substring(cut + 1) : null;
                var value = arg < args.Length ? args[arg] : null;
                arg++;
                names.Add(name.TrimStart('@', '$'));
                values.Add(value);
                message.Append(value switch
                {
                    null => string.Empty,
                    IFormattable f => f.ToString(format, CultureInfo.InvariantCulture),
                    _ => value.ToString(),
                });
                i = close;
            }
            else if (c == '}' && i + 1 < template.Length && template[i + 1] == '}')
            {
                message.Append('}');
                i++;
            }
            else
            {
                message.Append(c);
            }
        }
    }

    private static void AppendValue(StringBuilder json, object? value)
    {
        switch (value)
        {
            case null: json.Append("null"); break;
            case bool b: json.Append(b ? "true" : "false"); break;
            case int or long or short or byte or sbyte or ushort or uint or ulong:
                json.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); break;
            case double d when double.IsFinite(d): json.Append(d.ToString("R", CultureInfo.InvariantCulture)); break;
            case float f when float.IsFinite(f): json.Append(f.ToString("R", CultureInfo.InvariantCulture)); break;
            case IFormattable formattable: json.Append(Quote(formattable.ToString(null, CultureInfo.InvariantCulture))); break;
            default: json.Append(Quote(value.ToString() ?? string.Empty)); break;
        }
    }

    internal static string Quote(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (var c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(c);
                    break;
            }
        }

        return sb.Append('"').ToString();
    }
}
