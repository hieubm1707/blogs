---
title: 'Zero-downtime database migrations with PostgreSQL'
date: 2025-08-20
---
Deploying an app without downtime is fairly easy these days: `pm2 reload` or a Kubernetes rolling update takes care of it. The database is different. There is only one schema, and a single `ALTER TABLE` run at the wrong moment is enough to freeze the API for minutes. These are my notes on what to keep in mind when writing migrations for PostgreSQL (12 or later), so you don't have to wait for off-peak hours to deploy.

---

## Why migrations cause downtime

**Old and new code share one schema.** During a [rolling update](/posts/deploying-node-api-pm2-docker-kubernetes), the migration runs first, then new pods gradually replace the old ones. For that whole window both versions run against the new schema. If a migration renames `orders.total` to `orders.total_amount` in one step, every old pod that still runs `SELECT total` fails until the rollout is done. Rolling back the app doesn't help either, because the old version can't read the new schema.

So for every migration I check one thing: it must work with both the version that is running and the version about to be deployed.

**DDL takes locks, and locks queue up.** Most `ALTER TABLE` commands take an `ACCESS EXCLUSIVE` lock, which blocks even `SELECT`. Holding it for a few milliseconds is harmless. The problem is when a long query is already running on the table: the `ALTER` has to wait, and while it waits it blocks every query that arrives after it:

```text
t0  report:    SELECT ... FROM orders (runs 3 minutes)   holds ACCESS SHARE
t1  migration: ALTER TABLE orders ADD COLUMN note text   waits for t0
t2  API:       SELECT ... FROM orders WHERE id = 42      waits behind t1
t3  API:       INSERT INTO orders ...                    waits behind t1
```

The `ALTER` itself takes 2 ms, yet the API is stuck for 3 minutes: the pool runs out of connections, readiness fails, 5xx everywhere. The long query at `t0` could be a reporting job, a `pg_dump`, or a forgotten transaction sitting `idle in transaction`.

The fix is to never let a migration wait long for a lock:

```sql
SET lock_timeout = '5s';        -- give up instead of queueing in front of traffic
SET statement_timeout = '1min'; -- cap anything slower than expected
ALTER TABLE orders ADD COLUMN note text;
-- ERROR: canceling statement due to lock timeout (SQLSTATE 55P03)
```

If the lock isn't acquired within 5 seconds, the statement cancels itself, the API queries carry on, and latency on that table goes up by 5 seconds at most. The migration runner should retry after a few seconds when it gets `55P03`. `statement_timeout` is the second safety net, in case a statement turns out to rewrite the whole table. On the app side, also set `idle_in_transaction_session_timeout` so a forgotten transaction can't hold a lock forever.

## Expand and contract

For changes that break the running code (renames, dropping columns, type changes), the safe way is expand/contract: add the new thing next to the old one, move the app over to the new one, and only then remove the old one. Each step is a separate deploy.

Example, renaming `orders.total` to `orders.total_amount`:

| Deploy        | Migration (runs first)           | App writes               | App reads      |
| ------------- | -------------------------------- | ------------------------ | -------------- |
| 1             | `ADD COLUMN total_amount bigint` | `total`                  | `total`        |
| 2             |                                  | `total` + `total_amount` | `total`        |
| After deploy 2 | Backfill `total_amount`         |                          |                |
| 3             | `total_amount` NOT NULL          | `total` + `total_amount` | `total_amount` |
| 4             | `total` DROP NOT NULL            | `total_amount`           | `total_amount` |
| 5             | `DROP COLUMN total`              | `total_amount`           | `total_amount` |

A few places where the order is easy to get wrong:

- The backfill only runs once deploy 2 has fully rolled out. Until then, old pods still insert new rows without `total_amount`.
- Switching reads to the new column has to be its own deploy. Fold it into deploy 2 and new pods read `NULL` for rows that old pods just created.
- `total` must drop `NOT NULL` before the app stops writing it, or every insert fails.
- Dual-write is only correct if every place that writes to `orders` writes both columns. If an admin script or another service writes to the table directly, a trigger that copies `total` into `total_amount` is the safer bet.

Five deploys for one rename sounds like a lot, but every one of them can be rolled back and none needs a maintenance window. And if the old name is just a bit ugly without being misleading, I think leaving it alone is a reasonable choice too.

## Operations to replace with something safer

| Operation                                  | Problem                               | Use instead                                        |
| ------------------------------------------ | ------------------------------------- | -------------------------------------------------- |
| `CREATE INDEX`                             | Blocks writes while the index builds  | `CREATE INDEX CONCURRENTLY`                        |
| `DROP INDEX`                               | `ACCESS EXCLUSIVE` on the table       | `DROP INDEX CONCURRENTLY`                          |
| `ADD FOREIGN KEY`, `ADD CHECK`             | Scans the whole table under the lock  | Add with `NOT VALID`, then `VALIDATE CONSTRAINT`   |
| `ALTER COLUMN ... SET NOT NULL`            | Full scan under `ACCESS EXCLUSIVE`    | `CHECK ... NOT VALID`, `VALIDATE`, then `SET NOT NULL` |
| `ALTER COLUMN ... TYPE` (`int` → `bigint`) | Rewrites the table and its indexes    | New column, write both, backfill                   |
| `ADD COLUMN` with a volatile default       | Rewrites the table                    | Nullable column, `SET DEFAULT`, backfill           |
| `RENAME COLUMN`, `DROP COLUMN`             | Running pods fail immediately         | Expand/contract                                    |

`ADD COLUMN ... DEFAULT 'VND'` with a constant value is fine: since PostgreSQL 11 it only touches metadata. Only defaults like `gen_random_uuid()` or `clock_timestamp()` rewrite the table.

`CREATE INDEX CONCURRENTLY` has two things to watch. It can't run inside a transaction, so you have to turn transactions off for that one migration (`pgm.noTransaction()` in node-pg-migrate, `config = { transaction: false }` in Knex). And if it fails halfway, it leaves an `INVALID` index behind that `IF NOT EXISTS` still treats as existing. So before creating it, drop any index with the same name, which makes the migration safe to rerun.

`NOT NULL` on a large table is split into three migrations:

```sql
-- Migration 1: brief lock, no scan. New writes are checked from now on
ALTER TABLE orders ADD CONSTRAINT orders_total_amount_not_null
  CHECK (total_amount IS NOT NULL) NOT VALID;

-- Migration 2: scans the table, reads and writes keep going
ALTER TABLE orders VALIDATE CONSTRAINT orders_total_amount_not_null;

-- Migration 3: PostgreSQL 12+ trusts the validated CHECK and skips the scan
ALTER TABLE orders ALTER COLUMN total_amount SET NOT NULL;
ALTER TABLE orders DROP CONSTRAINT orders_total_amount_not_null;
```

Migrations 1 and 2 must run in separate transactions. In a single transaction, the strong lock from step 1 is held while step 2 scans the table, and the split buys you nothing. Foreign keys work the same way: `ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID`, then `VALIDATE CONSTRAINT`.

## Backfill in batches

A single `UPDATE orders SET total_amount = total` over tens of millions of rows is one huge transaction: it holds row locks until commit, WAL spikes and replicas lag, and a failure at 95% rolls back everything. I keep the backfill out of migrations and put it in a script that works in small batches:

```ts
let lastId = 0
for (;;) {
  const { rows } = await pool.query(
    `WITH batch AS (
       SELECT id FROM orders WHERE id > $1 ORDER BY id LIMIT 5000
     ), done AS (
       UPDATE orders o SET total_amount = o.total
       FROM batch WHERE o.id = batch.id AND o.total_amount IS NULL
     )
     SELECT max(id) AS last_id FROM batch`,
    [lastId]
  )
  if (rows[0].last_id === null) break // nothing left
  lastId = rows[0].last_id
  console.log('backfilled up to id', lastId) // resume from here if stopped
  await sleep(200) // let replicas and autovacuum catch up
}
```

It pages by `id` instead of `OFFSET`, so later batches don't rescan what came before. Each batch is one statement, so one short transaction, and row locks are released within milliseconds. The `total_amount IS NULL` condition makes it safe to run again as many times as needed. Run the script from one place only, such as a Kubernetes Job, never from every replica.

## Run migrations once, before the rollout

I don't run migrations in the container's start command (`pnpm migrate && node dist/server.js`). With 5 replicas, 5 processes race to migrate, a slow migration fails the startup probe, one failure crash-loops every pod, and the app's database user needs DDL rights it otherwise wouldn't.

Instead, the migration is a separate step that runs before the app deploys: a CI step, a Kubernetes Job using the same image, or a Helm `pre-upgrade` hook. If the migration fails, the pipeline stops and the old version keeps serving. node-pg-migrate and Knex both come with a lock so two overlapping pipelines don't migrate at the same time. If your tool doesn't, wrap it with `pg_try_advisory_lock` yourself.

If an ORM generates your migrations (Prisma, TypeORM...), read the SQL it produces before committing. Renaming a field in Prisma, for example, generates `DROP COLUMN` followed by `ADD COLUMN`, which means losing the data.

## Roll forward, not back

A `down` migration looks like a safety net, but in production it is rarely usable. A `down` that drops `total_amount` throws away everything written since deploy 1, and undoing a type change is one more full table rewrite.

With expand/contract, the schema at every step works with the previous app version, so when something goes wrong, rolling back the app (`kubectl rollout undo`) is enough and the database stays as it is. If the migration itself is wrong, write a new migration that fixes it. I only keep `down` for local development.

## Checklist before merging a migration

- Works with both the running app and the app about to be deployed.
- Has `lock_timeout` and `statement_timeout`, and the runner retries on `55P03`.
- No statement scans or rewrites a large table under `ACCESS EXCLUSIVE`.
- Indexes use `CONCURRENTLY`; constraints are added `NOT VALID` and validated in a separate migration.
- Renames, column drops and type changes are split across several deploys.
- Backfills live in a batched script, not in the migration.
- Tested on production-sized data, not just an empty dev database.
- Runs once before the rollout, never at app startup.

The list looks long, but most day-to-day migrations just add a column or an index, and for those, remembering `lock_timeout` and `CONCURRENTLY` is enough. Expand/contract only comes out when a change would break the code that is running.
