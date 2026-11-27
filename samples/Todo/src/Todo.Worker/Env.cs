
namespace Todo.Worker;

/// <summary>The bindings of the Worker: one D1 database, env binding <c>DB</c>.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>The todo database (<c>Migrations/0001_init.sql</c>).</summary>
    [D1Database("todo-db")]
    public partial D1Database Db { get; }
}
