---
title: 'Rate Limiting with Redis'
date: 2024-11-06
---
Every public API eventually meets a client that sends more requests than it should: a script guessing passwords, a bot spamming OTP requests, a partner system stuck in a retry loop. These are my notes on what I think matters when adding rate limiting: which algorithm to pick, why the state belongs in Redis, and how to set policies for different kinds of endpoints.

---

## Why and where

Rate limiting stops some familiar problems: login brute force, bots scraping data, someone calling `/otp/send` over and over to burn your SMS budget, or one customer calling so much that the API slows down for everyone. It also protects what sits behind the API: the database, the payment gateway, the search cluster.

It is not a DDoS defense. A large attack saturates the network long before any request reaches Node; that is the job of a CDN or WAF.

I usually split it into two layers:

- **At the edge** (CDN, nginx `limit_req`): coarse limits per IP, to stop junk before it costs the app anything.
- **In the app**: specific rules such as "5 failed logins for this account" or "60 requests per minute on the free plan". Only the app knows who is calling, so these rules have to live there.

## The algorithms

**Fixed window** counts requests in fixed slots (12:00:00 to 12:00:59, then 12:01:00...) and resets at each boundary. One `INCR` per request, the cheapest option. The weak spot is the boundary: with a limit of 100 per minute, a client can send 100 requests at 12:00:59 and another 100 at 12:01:00, so 200 requests in 2 seconds.

**Sliding window log** stores the timestamp of every request in a sorted set and only counts the ones inside the most recent window. Exact, but memory hungry, since every request becomes an entry.

**Sliding window counter** keeps two counters (the current slot and the previous one) and estimates with a weight. Say we are 25% into the current slot, the previous slot had 80 requests and this one has 30: usage is `80 × 0.75 + 30 = 90`. It assumes the previous slot's requests were spread evenly, so it is not exact, but it is close enough and the boundary burst is gone.

**Token bucket**: each client has a bucket holding up to `capacity` tokens, refilled at `rate` tokens per second. Each request takes a token; an empty bucket means `429`. It allows short bursts while keeping the long-term average, which suits mobile apps that fire several requests at once when a screen opens.

GCRA is a variant of the leaky bucket that stores a single number per key. The `redis-cell` module implements it.

| Algorithm              | State per key     | Accuracy              | Good for                       |
| ---------------------- | ----------------- | --------------------- | ------------------------------ |
| Fixed window           | 1 counter         | 2x at the boundary    | Coarse limits, daily quotas    |
| Sliding window log     | 1 entry/request   | Exact                 | Small limits that must be tight |
| Sliding window counter | 3 numbers         | Approximate, close    | Most API limits                |
| Token bucket           | 2 numbers         | Exact for its model   | Bursty clients                 |

My default is the sliding window counter. When bursts should be allowed, a token bucket.

## With several instances, the state lives in Redis

Counting in an in-memory `Map` is only correct when the app runs as one process. With several instances, each counts on its own:

```text
                ┌──► instance A   counts 100/100
client ──► LB ──┼──► instance B   counts 100/100
                └──► instance C   counts 100/100
                real limit: 300, not 100
```

A PM2 cluster with 4 workers makes the real limit 4 times higher, and every deploy resets the counters to 0. So the state needs a shared home, and Redis is the usual choice.

Once it is in Redis there is still a common mistake: `GET` the count, check it, then `INCR`. Two instances both read 99, both see it is under 100, both let the request through. The check and the update have to be atomic. For a fixed window, just `INCR` first and compare the value it returns. For anything with more steps, use a Lua script: Redis runs scripts atomically, nothing can run in between. Here is a trimmed-down sliding window counter:

```lua
-- KEYS[1]: hash per client, ARGV: limit, window (ms)
local limit, window = tonumber(ARGV[1]), tonumber(ARGV[2])
local t = redis.call('TIME') -- one clock for every app instance
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local start = now - (now % window)

local s = redis.call('HMGET', KEYS[1], 'start', 'cur', 'prev')
local cur, prev = tonumber(s[2]) or 0, tonumber(s[3]) or 0
if tonumber(s[1]) ~= start then
  prev = (tonumber(s[1]) == start - window) and cur or 0
  cur = 0
end

local used = prev * (window - (now - start)) / window + cur
if used + 1 > limit then return { 0, window - (now - start) } end

redis.call('HSET', KEYS[1], 'start', start, 'cur', cur + 1, 'prev', prev)
redis.call('PEXPIRE', KEYS[1], window * 2)
return { 1, 0 }
```

The script takes the time from Redis's `TIME` instead of receiving `Date.now()` from the app, so small clock drift between servers doesn't matter. All of a client's state sits in one key, so it also runs on Redis Cluster without `CROSSSLOT` errors. With ioredis, I register the script with `defineCommand` and call it like any other command.

## Return 429 with Retry-After

When a request is blocked, return `429 Too Many Requests` with a `Retry-After` header (seconds to wait). Well-behaved clients use it to know when to try again. The middleware is only a few lines:

```ts
const rateLimit = (opts: LimitOptions): RequestHandler => async (req, res, next) => {
  const key = `rl:${opts.name}:${opts.key(req)}`
  let result: [number, number]
  try {
    result = await redis.slidingWindow(key, opts.limit, opts.windowMs)
  } catch {
    // Redis is down or too slow: the policy decides
    if (opts.failOpen) return next()
    return res.status(503).set('Retry-After', '5').json({ message: 'Try again later' })
  }

  const [allowed, retryMs] = result
  if (!allowed) {
    res.set('Retry-After', String(Math.ceil(retryMs / 1000)))
    return res.status(429).json({ message: 'Too many requests' })
  }
  next()
}
```

There are also `RateLimit` / `RateLimit-Policy` headers, but they are still an IETF draft and the syntax has changed a few times. The one clients should rely on is `Retry-After`.

For the key, use the clearest identity you have: API key, user id, the account being logged into, the phone number receiving the OTP. IP is the last resort for anonymous requests, and there are two common mistakes with it. One is forgetting `trust proxy` behind a load balancer: `req.ip` is then the load balancer's address for every client, so everyone shares one bucket and gets blocked together. The other is setting `trust proxy` to `true`: a client sends a fake `X-Forwarded-For` and gets a fresh bucket on every request. Set it to the number of proxies actually in front of the app, for example `app.set('trust proxy', 1)`.

## A few common policies

**Login:** one limit per IP (one IP trying many accounts) and one per account (many IPs trying one account). You can add a lock that grows after a few failures: 30 seconds, 60 seconds, 120 seconds... I lock on the account + IP pair, because a lock on the account alone lets anyone lock someone else out by typing wrong passwords on purpose.

**OTP:** every SMS costs real money, so I stack several layers: per IP, per phone number, a daily ceiling for the whole system, and a cooldown of "one SMS per 60 seconds per number". The cooldown needs no algorithm, just `SET otp:cooldown:<phone> 1 EX 60 NX`: if the set succeeds, send; if not, the number is still cooling down.

**API plans:** the limit is read from the client's plan on each request, so an upgrade takes effect immediately.

```ts
const PER_MINUTE = { free: 60, pro: 600, enterprise: 6000 }

const perPlan = rateLimit({
  name: 'api-minute',
  windowMs: 60_000,
  limit: (req) => PER_MINUTE[req.apiClient.plan],
  key: (req) => `client:${req.apiClient.id}`
})
```

Quotas used for billing ("10,000 calls per month") should still be counted in the database too. Redis is for blocking, not for invoices.

## When Redis is down

Decide this up front: when Redis fails, let requests through (fail open) or block them (fail closed). I choose per endpoint:

| Endpoint                     | When Redis fails  | Why                                                    |
| ---------------------------- | ----------------- | ------------------------------------------------------ |
| General API, search          | Fail open         | A broken limiter shouldn't take the whole API down     |
| Login, OTP, password reset   | Fail closed (503) | Unlimited brute force or SMS spending is worse         |
| Paying customers' API        | Fail open + alert | They pay for the API to be available                   |

Fail open only works if the limiter fails fast. By default ioredis queues commands while it reconnects, so a dead Redis leaves every request hanging in the limiter. I give the limiter its own connection with `enableOfflineQueue: false` and a `commandTimeout` of around 100 ms.

## When a library is enough

For most cases, `express-rate-limit` plus `rate-limit-redis` is enough:

```ts
export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  passOnStoreError: true, // fail open
  store: new RedisStore({
    prefix: 'rl:api:',
    sendCommand: (command: string, ...args: string[]) =>
      redis.call(command, ...args) as Promise<RedisReply>
  })
})
```

The library handles `Retry-After`, the headers, grouping IPv6 by subnet, and warnings when `trust proxy` is wrong. The Redis store counts with a fixed window, so up to twice the limit can still get through at a boundary. For a general ceiling on the whole API, that is not worth worrying about.

## How I would choose

- **Just a general ceiling for the API:** `express-rate-limit` + `rate-limit-redis`, done in a few minutes.
- **Login, OTP, small limits that must be tight:** a Lua script like the one above, plus a cooldown with `SET NX EX`.
- **Clients that send in bursts:** token bucket.
- **Running more than one instance:** don't count in memory.

Coarse limits per IP at the edge, limits per user or account in the app. Decide fail open or fail closed for each endpoint, and always send `Retry-After` when you block.
