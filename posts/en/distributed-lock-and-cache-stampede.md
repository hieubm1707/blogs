---
title: 'Distributed locks and cache stampedes with Redis'
date: 2025-05-14
---
A cache makes an API faster, but it also brings a few annoying bugs: stale data that sticks around in the cache, or a hot key expiring and taking the database down with it. These are my notes on what to watch for when caching with Redis, how to stop a cache stampede, and when a Redis lock is the right tool and when it isn't.

---

## Cache-aside and invalidation

Cache-aside is the most common setup: read Redis first, on a miss query the database and write the result back to Redis. Redis knows nothing about the database, the app handles everything. The read side is fairly simple:

```ts
const withJitter = (seconds: number) =>
  seconds + Math.floor(Math.random() * seconds * 0.1)

async function getProduct(id: string) {
  const cached = await redis.get(`product:${id}`)
  if (cached !== null) return JSON.parse(cached) // may be "null"

  const product = await loadProductFromDb(id)
  const ttl = product ? withJitter(300) : 30 // cache misses too, but briefly
  await redis.set(`product:${id}`, JSON.stringify(product), 'EX', ttl)
  return product
}
```

The part that goes wrong is when the data changes.

**On write, delete the key instead of writing the new value to the cache.** Two requests change a price and commit 120 then 130, but their `SET` commands reach Redis in the opposite order. The cache now says 120 until the TTL runs out. Deleting the key has no ordering problem: the next reader loads whatever was committed.

**Delete after the commit.** If you delete before, while the transaction is still open, any reader that misses in between reads the old row and writes it back to the cache. Even deleting after the commit leaves a narrow gap:

```text
Reader A                        Writer B                    Redis
GET product:42 -> miss
SELECT -> price 100 (old row)
                                UPDATE price = 120; COMMIT
                                DEL product:42              (empty)
SET product:42 = price 100 ───────────────────────────────► stale until TTL
```

This is rare, it only happens when A is slow at exactly the wrong moment (a GC pause, a slow network). Two cheap mitigations: delete the key once more about a second later (delayed double delete), and give every key a TTL. The TTL is the last safety net: whatever slips through is only wrong until it expires.

**Add jitter to TTLs.** Keys written at the same time (warming the cache after a deploy, a bulk import) expire at the same time and miss all together. Adding a random 0 to 10% to the TTL, like `withJitter()` above, is enough to spread them out.

**Cache "not found" too.** Requests for ids that don't exist miss every time and hit the database every time. A bot walking through ids in order is enough to make the cache useless (cache penetration). The code above caches the `null` value as well, with a short TTL of 30 seconds. When a new record is created, remember to delete its key so the old `null` doesn't hide it.

## Cache stampede

A stampede happens when a hot key expires (or was just deleted) and a lot of requests miss at the same moment. They all run the same query against the database, the database slows down, queries take longer, so even more requests miss before anyone manages to fill the cache again. The heavier the query (a category page with joins and counts), the easier it is to go down this way.

There are four common fixes, and they combine well.

**Singleflight inside the process.** Inside one Node process, concurrent misses for the same key share a single promise. No Redis, no lock:

```ts
const inflight = new Map<string, Promise<unknown>>()

function singleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const pending = inflight.get(key)
  if (pending) return pending as Promise<T>

  const promise = fn().finally(() => inflight.delete(key))
  inflight.set(key, promise)
  return promise
}
```

Wrap the miss branch of `getProduct()` in it and 2,000 queries become 1 query per instance. With 10 instances the database sees 10 queries, which is usually fine. Set a timeout on the query (`statement_timeout` in Postgres), because one hanging load makes every waiting request hang with it.

**Redis lock.** When even one query per instance is too much (a heavy report, a slow third-party API), use a short Redis lock so only one instance in the whole cluster loads, while the others wait a bit and read the cache again. The cost is the latency of polling.

**Stale-while-revalidate.** Store a soft expiry inside the value and give the Redis key itself a much longer TTL. Past the soft expiry, readers still get the old value right away, and one request (the one that wins a short `SET NX` key) refreshes it in the background. Normal requests never wait for the database; in exchange, users may see old data for one extra refresh cycle. It's the same idea as the `stale-while-revalidate` directive in the [HTTP caching](/posts/http-cache) post.

**Probabilistic early expiration (XFetch).** Each reader randomly decides whether to refresh early, with a probability that grows as expiry gets closer. Usually only one request refreshes ahead of time, and nobody sees a miss. The refresh condition is `now - δ * β * ln(random()) >= expiry`, where `δ` is how long the last load took and `β` defaults to 1. No lock needed, but you have to store `δ` and the expiry in the value.

| Technique              | Stops the herd across instances | Readers wait?             | Serves stale data? |
| ---------------------- | ------------------------------- | ------------------------- | ------------------ |
| Singleflight           | No, 1 query per instance        | Yes, on a miss            | No                 |
| Redis lock             | Yes                             | Yes, polling              | No                 |
| Stale-while-revalidate | Yes                             | Only when the key is gone | Yes, bounded       |
| XFetch                 | Mostly                          | Only the early refresher  | No                 |

For read-heavy data like product pages, my default is singleflight plus stale-while-revalidate, with jitter on every TTL. I only reach for a Redis lock when the load is really expensive.

## Writing a Redis lock correctly

A Redis lock is a key that only exists while someone holds it: `SET key token NX PX ttl`. `NX` lets only one client set it, `PX` makes the lock expire if its holder crashes, and the random `token` tells you who owns it.

The most common mistake is releasing with a plain `DEL`. A's work runs longer than the TTL, the lock expires, B takes the lock, then A finishes and `DEL`s B's lock. Release has to check the token before deleting, and those two steps must be atomic, so I use a Lua script:

```ts
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`

async function acquireLock(key: string, ttlMs: number) {
  const token = randomUUID()
  const ok = await redis.set(key, token, 'PX', ttlMs, 'NX')
  return ok === 'OK' ? token : null
}

async function releaseLock(key: string, token: string) {
  return (await redis.eval(RELEASE, 1, key, token)) === 1
}
```

For long-running work you can add a watchdog that extends the lock periodically (also a Lua script that checks the token, then `PEXPIRE`). But the watchdog runs on the same event loop as the work, so when the event loop is blocked, it stops too.

## The limits of a Redis lock

Even written correctly, a Redis lock can end up held by two clients. Client 1 takes the lock and then hits a 15 second GC pause, the lock expires, client 2 takes it and writes. Client 1 resumes, still believes it holds the lock, and writes too. The pause can come from GC, a CPU-throttled container, or a slow network. A Redis failover does the same thing, because replication is asynchronous: a lock just written to the primary may not have reached the replica before the replica gets promoted.

Martin Kleppmann's fix is a fencing token: every successful acquire returns an increasing number, the client sends it with every write, and the storage rejects writes carrying a token lower than one it has already seen (something like `WHERE fence < $3`). But at that point, what keeps the data correct is a conditional write in the database. Redis only reduces how often the conflict happens.

Redlock (a lock across 5 independent Redis servers) fixes the failover case but not the pause case, and it has no fencing token either. I don't use it.

So before adding a lock, I ask: what happens if two holders run at once? If the answer is one extra query or a duplicate API call (refreshing a cache, a cron job running on several replicas), a Redis lock is enough. If the answer is overselling stock, charging twice or double booking a room, the database should handle it.

## When data must be correct, use the database

Postgres already has locks tied to transactions: they can't expire while the transaction is running, and if the connection dies they are released together with the uncommitted changes.

Take decrementing stock. The approach many people think of is: take a Redis lock, `SELECT stock`, check it, then `UPDATE`. One pause between the `SELECT` and the `UPDATE` and two requests both see 1 item left. The database can do it in a single statement:

```sql
-- Check and decrement under the row lock, never below zero
UPDATE products SET stock = stock - $2
WHERE id = $1 AND stock >= $2;
-- rowCount = 0 means out of stock
```

When the rule doesn't fit in a `WHERE` clause:

- **`SELECT ... FOR UPDATE`**: lock the rows you read, check the rule in code, then write, all in one transaction.
- **`pg_advisory_xact_lock(key)`**: when there is no row to lock yet, for example a voucher that can only be used 100 times. The lock is released on commit or rollback.
- **`UNIQUE` or exclusion constraints**: block duplicates at the data level, for example two bookings with overlapping times.

How these fit together with orders and bookings is in the [idempotency](/posts/idempotency-payments-orders-bookings) post.

## How I would choose

- **Caching read-heavy data:** cache-aside, delete the key after the commit, TTLs with jitter, cache `null` with a short TTL.
- **Hot keys with expensive loads:** singleflight first, add stale-while-revalidate if data a few tens of seconds old is acceptable. Keep the Redis lock for loads that are really expensive.
- **A cron job that should run on only one replica:** `SET NX PX` with a Lua release is enough, or `pg_try_advisory_lock` if you don't want to tune a TTL. The job should still be safe to run twice.
- **Stock, payments, bookings:** let the database handle it with conditional `UPDATE`s, constraints and `FOR UPDATE`. Don't rely on a Redis lock.

A Redis lock is handy for not doing the same work several times. Whether the data is correct is something I leave to the place where the data lives.
