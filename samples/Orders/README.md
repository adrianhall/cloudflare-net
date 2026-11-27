# Orders: the reference app

The reference application of Cloudflare Workers for .NET: an HTTP API on **D1**, a **Durable Object** per customer, an **`OrderWorkflow`** and a **Queue**, in one Worker.

```
POST /orders ──► D1 (orders) ──► OrderCounter DO (customer's order number) ──► OrderWorkflow instance order-{id} ──► queue order-events
                                                                                    reserve → charge (retried) → wait "shipped" (timeout) → complete
                                                                                    every step writes order_status (+ order_events) in D1
queue consumer (this Worker) ──► logs and records "placed" in order_events
POST /orders/{id}/ship?carrier=dhl ──► the "shipped" event of the workflow
GET  /orders/{id}/status ──► status, workflow state and events
```

## Routes

| Route | What |
| --- | --- |
| `GET /orders`, `GET /orders/count`, `GET /orders/{id}` | list, count, read one (unchanged by the fulfilment; the parity golden pins their JSON) |
| `POST /orders` | create `{ "customer", "amountCents", "note", "shipWithinSeconds"? }`: 201, `Location`, plus `x-order-sequence` (the customer's order number, from the Durable Object) and `x-workflow-instance` (`order-{id}`) |
| `POST /orders/{id}/ship?carrier=ups` | sends the `shipped` event (202; 404 for an unknown order) |
| `GET /orders/{id}/status` | `{ orderId, status, detail, workflowState, events }` (404 for an unknown order). A separate route: `GET /orders/{id}` keeps its body, which both parity suites compare with a golden file |
| `POST /orders/bulk`, `DELETE /orders/{id}` (`X-Api-Key`), `GET /diagnostics/*` | the D1 batch, the `[Secret]` guard and the D1 boundary diagnostics of earlier phases |

## The fulfilment

- **`OrderCounter`** (`OrderCounter.cs`): one SQLite-backed object per customer; `NextAsync()` gives 1, 2, 3, ...
- **`OrderWorkflow`** (`OrderWorkflow.cs`): `reserve` → `charge` → wait for `shipped` (default one day, `shipWithinSeconds` per order) → `complete`. `charge` is simulated: a customer whose name starts with `flaky` is declined on the first attempt and the step's retry policy (3 retries, 100 ms) succeeds; a charge above 1,000,000 cents is refused for good (`NonRetryableException`), the order ends `payment-failed`; an order not shipped in time ends `shipping-timeout`. The status updates are D1 writes **inside steps**, so a replay does not repeat them.
- **Queue** (`FulfilmentHandlers.cs`): `POST /orders` sends `OrderPlaced` to `order-events`; the `[QueueConsumer]` of this Worker logs it and records `placed` in `order_events`.
- **Migrations**: `0001_init.sql` (orders), `0002_fulfilment.sql` (`order_status`, `order_events`). Apply locally with `cf d1 migrations apply <id> --local --dir Migrations` (the workerd test does).
- **`cloudflare.dotnet.ts`** (generated, committed): the D1, Durable Object (`OrderCounter`, SQLite), workflow (`<worker>-order-workflow`) and queue (`order-events`, producer and consumer) entries, the secret and the variable.

## Local D1 id and the queue name

- **D1:** `cf d1 migrations apply` takes a database **id** even locally and the generated binding has none, so `cloudflare.config.ts` pins `LOCAL_D1_ID` (also in the `migrate:local` script and the workerd test). A deployed run sets `CFW_D1_ID` (and `CFW_D1_NAME`), or only `CFW_D1_NAME` to let `cf deploy` provision it: local versus deployed follows those variables, not `CFW_WORKER_HOST`.
- **Queue:** declared as `order-events`; `CFW_QUEUE_ORDER_EVENTS=<name>` deploys it under another name (the generated fragment renames the binding and the consumer trigger, the Worker host maps the deployed name back, so the consumer is still found). The deploy harness uses `cfw-e2e-<runid>-orders-q`. Tested under `cf dev` by WT-ORDERS-QUEUE.

## Run it

```bash
npm install
dotnet publish -c Release
cf d1 migrations apply 7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b --local --dir Migrations   # the local database id is pinned in cloudflare.config.ts
echo 'API_TOKEN=local-only' > .dev.vars
npm run dev                                                                              # cf dev
curl -i -X POST localhost:8787/orders -d '{"customer":"Ada","amountCents":1250}' -H 'content-type: application/json'
curl localhost:8787/orders/1/status
curl -X POST 'localhost:8787/orders/1/ship?carrier=dhl'
curl localhost:8787/orders/1/status
```

## Tests

- `tests/Orders.Tests` (16): the test kit's D1 fake, Durable Object fake, `WorkflowSimulator` and `QueueFake`: the golden parity script, the admin route, and `FulfilmentTests` (sequence numbers per customer, the queue message and consumer, the full workflow, the retried charge, the refused charge, the shipping timeout, 404s).
- `tests/Workerd.IntegrationTests/orders.test.mjs`: under `cf dev` the parity script (WT-D1), the secret, the typed-column path and **WT-ORDERS-FLOW**: place, charge, `placed` from the queue, ship, complete, with every status read from `GET /orders/{id}/status`; `orders-queue.test.mjs` (WT-ORDERS-QUEUE) runs the same app with the queue renamed.

## Size (reference, `dotnet publish -c Release`, production build, runtime 11.0.0, JIT)

| | raw | gzip | brotli |
| --- | --- | --- | --- |
| Worker folder (`bin/worker.reports/size-report.json`) | 3,693 KiB (3,782,039 B) | 1,373 KiB | 1,274 KiB |
| Wrangler build output (`cf build --mode production`, `.cloudflare/output`) | 4,662 KiB (4,773,605 B) | | |

Budget 9,216 KiB. The largest managed assemblies: `System.Private.CoreLib` 1,342 KiB, `System.Text.Json` 232 KiB, `Cloudflare.Workers` 138 KiB, `Orders` 131 KiB. The size before the fulfilment (earlier phase): Worker folder 3,514 KiB raw / 1,306 KiB gzip. The deployed `Total Upload` of this version has not been measured (the last deployed Orders, before the fulfilment, uploaded 3,497.9 KiB, gzip 1,274.1 KiB).
