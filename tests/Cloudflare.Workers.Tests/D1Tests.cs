using System.Text;
using Cloudflare.Workers.D1;
using Cloudflare.Workers.Testing;
using Cloudflare.Workers.Tests.TestWorker;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-D1")]
public class D1Tests
{
    private static async Task<long> Count(D1Database db) => await db.Prepare("SELECT COUNT(*) FROM orders").FirstValueAsync<long>();

    [Fact]
    public async Task Statements_bind_values_run_and_report_meta()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var run = await db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES (?1, ?2, ?3)").Bind("Ada", 1250, "first").RunAsync();
        Assert.Equal(1, run.Changes);
        Assert.Equal(1, run.LastRowId);
        Assert.True(run.Meta.ChangedDb);
        Assert.Equal(1, run.Meta.RowsWritten);
        var order = await db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders WHERE id = ?1").Bind(1).FirstAsync<Order>();
        Assert.Equal(new("Ada", 1250, "first"), (order!.Customer, order.AmountCents, order.Note));
        Assert.True(order.CreatedAt > new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        Assert.Null(await db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders WHERE id = ?1").Bind(99).FirstAsync<Order>());
    }

    [Fact]
    public async Task Unnamed_question_mark_parameters_bind_in_order()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        await db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES (?, ?)").Bind("Bob", 5).RunAsync();
        Assert.Equal("Bob", await db.Prepare("SELECT customer FROM orders WHERE amount_cents = ?").Bind(5).FirstValueAsync<string>());
    }

    [Fact]
    public void A_statement_takes_at_most_100_bound_values()
    {
        using var app = TestApp.Create();
        var statement = app.Database.Prepare("SELECT 1");
        statement.Bind(new D1Value[100]);
        var e = Assert.Throws<ArgumentException>(() => statement.Bind(new D1Value[101]));
        Assert.Contains("at most 100", e.Message);
    }

    [Fact]
    public async Task A_statement_with_100_parameters_runs()
    {
        using var app = TestApp.Create();
        var sql = "SELECT " + string.Join(" + ", Enumerable.Range(1, 100).Select(i => "?" + i));
        var values = Enumerable.Range(1, 100).Select(i => (D1Value)i).ToArray();
        Assert.Equal(5050, await app.Database.Prepare(sql).Bind(values).FirstValueAsync<long>());
    }

    [Fact]
    public async Task Every_supported_value_type_round_trips_through_bind_and_the_row_reader()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        await db.ExecAsync("CREATE TABLE t(i INTEGER, r REAL, s TEXT, b INTEGER, x BLOB, d TEXT, g TEXT, n TEXT)");
        var when = new DateTimeOffset(2026, 11, 26, 12, 30, 45, 123, TimeSpan.FromHours(1));
        var guid = Guid.NewGuid();
        string? none = null;
        await db.Prepare("INSERT INTO t VALUES (?1,?2,?3,?4,?5,?6,?7,?8)").Bind(42L, 1.5, "héllo ✓", true, new byte[] { 1, 2, 3 }, when, guid, none).RunAsync();
        var raw = await db.Prepare("SELECT * FROM t").RawAsync(columnNames: true);
        Assert.Equal(["i", "r", "s", "b", "x", "d", "g", "n"], raw.Columns);
        var row = Assert.Single(raw.Rows);
        Assert.Equal(42, row[0].AsInt64());
        Assert.Equal(1.5, row[1].AsDouble());
        Assert.Equal("héllo ✓", row[2].AsString());
        Assert.Equal(1, row[3].AsInt64());
        Assert.Equal([1, 2, 3], row[4].AsBytes());
        Assert.Equal(when, DateTimeOffset.Parse(row[5].AsString(), null, System.Globalization.DateTimeStyles.RoundtripKind));
        Assert.Equal(guid.ToString("D"), row[6].AsString());
        Assert.Equal(D1ValueKind.Null, row[7].Kind);
        Assert.Equal(guid, await db.Prepare("SELECT g FROM t").FirstValueAsync<Guid>());
        Assert.Equal(when, await db.Prepare("SELECT d FROM t").FirstValueAsync<DateTimeOffset>());
        Assert.True(await db.Prepare("SELECT b FROM t").FirstValueAsync<bool>());
        Assert.Equal([1, 2, 3], await db.Prepare("SELECT x FROM t").FirstValueAsync<byte[]>());
        Assert.Equal(1.5, await db.Prepare("SELECT r FROM t").FirstValueAsync<double>());
        Assert.Equal(42, await db.Prepare("SELECT i FROM t").FirstValueAsync<int>());
        Assert.Null(await db.Prepare("SELECT n FROM t").FirstValueAsync<string?>());
        Assert.Null(await db.Prepare("SELECT i FROM t WHERE i = 0").FirstValueAsync<long?>());
        Assert.Equal(42L, await db.Prepare("SELECT i FROM t").FirstValueAsync<long?>());
    }

    [Fact]
    public void Null_has_no_implicit_conversion_from_the_literal_but_null_variables_convert()
    {
        string? text = null;
        byte[]? bytes = null;
        Assert.Equal(D1ValueKind.Null, ((D1Value)text).Kind);
        Assert.Equal(D1ValueKind.Null, ((D1Value)bytes).Kind);
        Assert.Equal(D1ValueKind.Null, D1Value.Null.Kind);
        Assert.Equal(D1ValueKind.Null, default(D1Value).Kind);
        Assert.Equal("D1Value(Text)", ((D1Value)"secret").ToString()); // ToString never shows the value
    }

    [Fact]
    public async Task Int64_beyond_2_pow_53_is_rejected_on_bind_and_throws_when_read()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        Assert.Equal((1L << 53) - 1, (long)await db.Prepare("SELECT ?1").Bind((1L << 53) - 1).FirstValueAsync<long>());
        Assert.Throws<ArgumentOutOfRangeException>(() => (D1Value)(1L << 53));
        Assert.Throws<ArgumentOutOfRangeException>(() => (D1Value)long.MaxValue);
        Assert.Throws<ArgumentOutOfRangeException>(() => (D1Value)long.MinValue);
        var read = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT 9007199254740993 AS big").FirstValueAsync<long>());
        Assert.Contains("2^53", read.Message);
        // The documented workaround: select large ids as TEXT.
        Assert.Equal("9007199254740993", await db.Prepare("SELECT CAST(9007199254740993 AS TEXT)").FirstValueAsync<string>());
        Assert.Equal((1L << 53) - 1, await db.Prepare("SELECT 9007199254740991").FirstValueAsync<long>());
    }

    [Fact]
    public async Task A_non_integer_number_is_not_a_long()
    {
        using var app = TestApp.Create();
        await Assert.ThrowsAsync<D1Exception>(async () => await app.Database.Prepare("SELECT 1.5").FirstValueAsync<long>());
    }

    [Fact]
    public async Task A_null_in_a_non_nullable_property_names_the_column()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        await db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES ('x', 1, NULL)").RunAsync();
        var e = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT id, NULL AS customer, amount_cents, note, created_at FROM orders").FirstAsync<Order>());
        Assert.Contains("'customer'", e.Message);
        var missing = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT id FROM orders").FirstAsync<Order>());
        Assert.Contains("no column", missing.Message);
    }

    [Fact]
    public async Task A_batch_is_atomic_and_the_failing_statement_index_is_reported()
    {
        using var app = TestApp.Create();
        var ok = await app.PostJson("/orders", """{"customer":"seed","amountCents":1,"note":null}""");
        Assert.Equal(201, ok.Status);
        var before = await Count(app.Database);
        var failed = await app.Host.InvokeAsync(new TestRequest("POST", "/orders/batch?fail=1"));
        Assert.Equal(409, failed.Status);
        Assert.Equal("batch failed at 1", failed.Text);
        Assert.Equal(before, await Count(app.Database)); // statement 0 was rolled back
        var good = await app.Host.InvokeAsync(new TestRequest("POST", "/orders/batch"));
        Assert.Equal("1,1", good.Text);
        Assert.Equal(before + 2, await Count(app.Database));
    }

    [Fact]
    public async Task Batch_results_have_per_statement_meta_and_map_rows()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var results = await db.BatchAsync(
        [
            db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('a', 1)"),
            db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('b', 2)"),
            db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders ORDER BY id"),
        ]);
        Assert.Equal(3, results.Count);
        Assert.Equal([1, 1, 0], results.Select(r => r.Meta.Changes));
        Assert.Equal(2, results[2].RowCount);
        Assert.Equal(["id", "customer", "amount_cents", "note", "created_at"], results[2].Columns);
        Assert.Equal(["a", "b"], results[2].Map<Order>().Select(o => o.Customer));
        Assert.Empty(await db.BatchAsync([]));
    }

    [Fact]
    public async Task Statements_of_a_batch_must_belong_to_one_database()
    {
        using var app = TestApp.Create();
        using var other = new D1Fake();
        var env = TestEnv.Create().WithD1("OTHER", other);
        using var host2 = TestHost.Create(env);
        var foreign = new D1Database(host2.EnvHandle, "OTHER").Prepare("SELECT 1");
        host2.Dispose();
        await Assert.ThrowsAsync<ArgumentException>(async () => await app.Database.BatchAsync([foreign]));
    }

    [Fact]
    public async Task Exec_runs_scripts_and_errors_do_not_echo_bound_values()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var exec = await db.ExecAsync("CREATE TABLE a(x); CREATE TABLE b(y);");
        Assert.Equal(2, exec.Count);
        var syntax = await Assert.ThrowsAsync<D1Exception>(async () => await db.ExecAsync("THIS IS NOT SQL"));
        Assert.NotEmpty(syntax.Message);
        var failed = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("INSERT INTO missing_table VALUES (?1)").Bind("s3cr3t-bound-value").RunAsync());
        Assert.DoesNotContain("s3cr3t-bound-value", failed.Message);
        Assert.Equal(0, failed.StatementIndex);
    }

    [Fact]
    public async Task FirstValue_without_a_row_throws_unless_the_type_is_nullable_and_an_unsupported_type_is_rejected()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var e = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT id FROM orders").FirstValueAsync<long>());
        Assert.Contains("no rows", e.Message);
        Assert.Null(await db.Prepare("SELECT id FROM orders").FirstValueAsync<long?>());
        await db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('a', 1)").RunAsync();
        await Assert.ThrowsAsync<NotSupportedException>(async () => await db.Prepare("SELECT 1").FirstValueAsync<decimal>());
        await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT note FROM orders").FirstValueAsync<long>()); // NULL into a non-nullable
    }

    [Fact]
    public async Task An_uninitialised_statement_and_cancellation_before_dispatch_are_handled()
    {
        using var app = TestApp.Create();
        await Assert.ThrowsAnyAsync<InvalidOperationException>(async () => await default(D1Statement).RunAsync());
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await app.Database.Prepare("SELECT 1").RunAsync(cts.Token));
        Assert.Throws<ArgumentException>(() => app.Database.Prepare(" "));
    }

    [Theory]
    [InlineData(D1TransportMode.Json)]
    [InlineData(D1TransportMode.Columns)]
    [InlineData(D1TransportMode.Automatic)]
    public async Task Both_transports_give_identical_rows_including_nulls_blobs_reals_and_mixed_columns(D1TransportMode mode)
    {
        using var app = TestApp.Create(mode: mode);
        var db = app.Database;
        await db.ExecAsync("CREATE TABLE m(i INTEGER, ni INTEGER, r REAL, s TEXT, b BLOB, mixed)");
        await db.BatchAsync(
        [
            db.Prepare("INSERT INTO m VALUES (?1, ?2, ?3, ?4, ?5, ?6)").Bind(1, 10, 0.5, "a", new byte[] { 9 }, 5),
            db.Prepare("INSERT INTO m VALUES (?1, ?2, ?3, ?4, ?5, ?6)").Bind(2, D1Value.Null, 1.25, D1Value.Null, D1Value.Null, "text"),
            db.Prepare("INSERT INTO m VALUES (?1, ?2, ?3, ?4, ?5, ?6)").Bind(3000000000L, 30, 2.0, "c", new byte[] { 1, 2 }, 1.5),
        ]);
        var raw = await db.Prepare("SELECT * FROM m ORDER BY rowid").RawAsync(true);
        Assert.Equal(["i", "ni", "r", "s", "b", "mixed"], raw.Columns);
        Assert.Equal([1L, 2L, 3000000000L], raw.Rows.Select(r => r[0].AsInt64()));
        Assert.Equal([D1ValueKind.Integer, D1ValueKind.Null, D1ValueKind.Integer], raw.Rows.Select(r => r[1].Kind));
        Assert.Equal([0.5, 1.25, 2.0], raw.Rows.Select(r => r[2].AsDouble()));
        Assert.Equal(["a", null, "c"], raw.Rows.Select(r => r[3].Kind == D1ValueKind.Null ? null : r[3].AsString()));
        Assert.Equal([[9], null, [1, 2]], raw.Rows.Select(r => r[4].Kind == D1ValueKind.Null ? null : r[4].AsBytes()));
        Assert.Equal(D1ValueKind.Text, raw.Rows[1][5].Kind);
        if (mode != D1TransportMode.Automatic) Assert.Equal(mode, app.Db.LastMode);
    }

    [Fact]
    public async Task Small_results_use_the_json_frame_and_large_ones_typed_columns()
    {
        using var app = TestApp.Create();
        await app.Host.InvokeAsync(new TestRequest("POST", "/seed/5"));
        await app.Get("/orders");
        Assert.Equal(D1TransportMode.Json, app.Db.LastMode);
        await app.Host.InvokeAsync(new TestRequest("POST", "/seed/60"));
        var all = await app.Get("/orders");
        Assert.Equal(D1TransportMode.Columns, app.Db.LastMode);
        var rows = System.Text.Json.JsonDocument.Parse(all.Text).RootElement;
        Assert.Equal(65, rows.GetArrayLength());
        Assert.Equal("seed-0", rows[0].GetProperty("customer").GetString());
        Assert.Equal(JsonValueKindOf("null"), rows[0].GetProperty("note").ValueKind); // i % 3 == 0 stores NULL
        Assert.Equal("n1", rows[1].GetProperty("note").GetString());
    }

    private static System.Text.Json.JsonValueKind JsonValueKindOf(string json) => System.Text.Json.JsonDocument.Parse(json).RootElement.ValueKind;

    [Fact]
    public async Task A_large_result_over_8_KB_uses_columns_even_with_few_rows()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        await db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES ('big', 1, ?1)").Bind(new string('x', 10_000)).RunAsync();
        var order = await db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders").FirstAsync<Order>();
        Assert.Equal(10_000, order!.Note!.Length);
        Assert.Equal(D1TransportMode.Columns, app.Db.LastMode);
    }

    [Fact]
    public async Task Changes_counts_rows_changed_by_INSERT_RETURNING_and_stays_zero_for_a_SELECT_after_a_write()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var results = await db.BatchAsync(
        [
            db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('a', 1) RETURNING id"),
            db.Prepare("SELECT 1 AS one"),
            db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('b', 2), ('c', 3) RETURNING id, customer"),
            db.Prepare("UPDATE orders SET amount_cents = amount_cents + 1 WHERE amount_cents < 3 RETURNING id"),
            db.Prepare("SELECT id FROM orders"),
            db.Prepare("DELETE FROM orders WHERE id = 3"),
        ]);
        Assert.Equal([1, 0, 2, 2, 0, 1], results.Select(r => r.Meta.Changes));
        Assert.Equal([1, 0, 2, 2, 0, 1], results.Select(r => r.Meta.RowsWritten));
        Assert.Equal(3, results[2].Meta.LastRowId);
        var single = await db.Prepare("INSERT INTO orders(customer, amount_cents) VALUES ('d', 4) RETURNING id").RunAsync();
        Assert.Equal(1, single.Changes);
        Assert.True(single.Meta.ChangedDb);
    }

    [Fact]
    public async Task A_32_bit_read_outside_the_int_range_is_a_D1Exception_naming_the_column()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var scalar = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT 3000000000").FirstValueAsync<int>());
        Assert.Contains("32-bit", scalar.Message);
        await db.ExecAsync("CREATE TABLE t(id INTEGER, qty INTEGER, level INTEGER, previous INTEGER, mood TEXT, alt TEXT, price REAL, discount REAL)");
        await db.Prepare("INSERT INTO t VALUES (1, 3000000000, 0, NULL, 'Low', NULL, 1.5, NULL)").RunAsync();
        var mapped = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT * FROM t").FirstAsync<Ticket>());
        Assert.Contains("'qty'", mapped.Message);
        await db.Prepare("UPDATE t SET qty = -2147483648").RunAsync();
        Assert.Equal(int.MinValue, (await db.Prepare("SELECT * FROM t").FirstAsync<Ticket>())!.Qty);
        await db.Prepare("UPDATE t SET qty = 2147483648").RunAsync();
        await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT * FROM t").FirstAsync<Ticket>());
        await db.Prepare("UPDATE t SET qty = 2147483647, level = 3000000000").RunAsync();
        var nullableOverflow = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT 3000000000 AS previous").FirstValueAsync<int?>());
        Assert.Contains("32-bit", nullableOverflow.Message);
    }

    [Fact]
    public async Task Enums_map_as_integers_or_as_member_names_and_nullable_enums_and_decimals_keep_null()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        await db.ExecAsync("CREATE TABLE t(id INTEGER, qty INTEGER, level INTEGER, previous INTEGER, mood TEXT, alt TEXT, price REAL, discount REAL)");
        await db.BatchAsync(
        [
            db.Prepare("INSERT INTO t VALUES (1, 5, 2, NULL, 'High', NULL, 12.5, NULL)"),
            db.Prepare("INSERT INTO t VALUES (2, 6, 0, 1, 'Urgent', 'Low', 0.25, 3.75)"),
        ]);
        var all = (await db.Prepare("SELECT * FROM t ORDER BY id").AllAsync<Ticket>()).Results;
        Assert.Equal(new Ticket(1, 5, Level.Urgent, null, Level.High, null, 12.5m, null), all[0]);
        Assert.Equal(new Ticket(2, 6, Level.Low, Level.High, Level.Urgent, Level.Low, 0.25m, 3.75m), all[1]);
        await db.Prepare("UPDATE t SET mood = 'Nonsense' WHERE id = 2").RunAsync();
        var bad = await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT * FROM t WHERE id = 2").FirstAsync<Ticket>());
        Assert.Contains("'mood'", bad.Message);
        Assert.Contains("Nonsense", bad.Message);
        Assert.Contains("Level", bad.Message);
        await db.Prepare("UPDATE t SET mood = NULL WHERE id = 2").RunAsync();
        await Assert.ThrowsAsync<D1Exception>(async () => await db.Prepare("SELECT * FROM t WHERE id = 2").FirstAsync<Ticket>()); // NULL into a non-nullable enum
    }

    [Fact]
    public void A_statement_is_at_most_100_KB_of_UTF8_and_the_limit_counts_bytes()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var padding = D1Database.MaxStatementBytes - Encoding.UTF8.GetByteCount("SELECT 1 /**/");
        db.Prepare("SELECT 1 /*" + new string('x', padding) + "*/"); // exactly 100,000 bytes
        var tooLong = Assert.Throws<ArgumentException>(() => db.Prepare("SELECT 1 /*" + new string('x', padding + 1) + "*/"));
        Assert.Contains("100000", tooLong.Message);
        var multiByte = new string('€', 33_400); // 33,400 characters, 100,200 bytes
        Assert.True(multiByte.Length < D1Database.MaxStatementBytes);
        Assert.Throws<ArgumentException>(() => db.Prepare("SELECT '" + multiByte + "'"));
    }

    [Fact]
    public async Task A_few_rows_of_non_ASCII_text_cross_the_8_KB_threshold_by_UTF8_bytes()
    {
        using var app = TestApp.Create();
        var db = app.Database;
        var text = new string('€', 2600); // 2,600 UTF-16 units but 7,800 UTF-8 bytes per row
        await db.Prepare("INSERT INTO orders(customer, amount_cents, note) VALUES ('x', 1, ?1), ('y', 2, ?1)").Bind(text).RunAsync();
        var rows = await db.Prepare("SELECT id, customer, amount_cents, note, created_at FROM orders").AllAsync<Order>();
        Assert.Equal(2, rows.Results.Count);
        Assert.Equal(D1TransportMode.Columns, app.Db.LastMode);
        Assert.Equal(text, rows.Results[0].Note);
    }
}
