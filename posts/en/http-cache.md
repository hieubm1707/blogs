---
title: 'HTTP Caching: How It Works and How to Use It'
date: 2024-01-17
---
While looking into HTTP caching for an Express backend, my first question was: once the server calls `res.setHeader('Cache-Control', 'public, max-age=3600')`, does the client need to configure something before the API gets cached? It does not, and to see why, you need to know **who stores the cache and who gives the orders**. This post covers how HTTP caching works, its pros and cons, and an integration example with a TypeScript (Express) server and a JavaScript client.

---

## Who stores, who gives the orders

```text
App code ──► [ client HTTP cache ] ──► [ CDN / proxy ] ──► Server (Express)
              browser cache,           Cloudflare,         res.setHeader('Cache-Control', ...)
              URLSession cache,        nginx proxy_cache   = instructions for the layers on the left
              OkHttp Cache
```

- **The server stores nothing.** It only attaches instructions to the response, such as "anyone may keep this response for 3600 seconds".
- **A cache layer** (inside the client's HTTP library, or a CDN) is what stores the response and decides whether the next request needs to reach the server.
- **The app code knows nothing.** It still calls `fetch('/api/about')` as usual, and the cache layer answers by itself while the copy is still valid.

So the client does not need to "configure Cache-Control". The real requirement is that **the client has an HTTP cache layer turned on**. If no layer reads the header, `Cache-Control` does nothing.

### Which clients have a cache built in

| Client                        | Built-in HTTP cache?                                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| Web browser                   | ✅ Automatic, nothing to do                                                              |
| iOS `URLSession` / Alamofire  | ✅ `URLCache.shared` by default, but it is small, so large responses are not stored     |
| Android OkHttp / Retrofit     | ❌ Must be enabled: `OkHttpClient.Builder().cache(Cache(dir, 10L * 1024 * 1024))`        |
| Flutter `http` / Dio          | ❌ Needs a plugin such as `dio_cache_interceptor`                                         |
| Node.js `fetch` / axios       | ❌ None                                                                                   |
| Postman, curl                 | ❌ None, every send goes straight to the server                                           |

For clients without a cache, the headers still pay off once you put a CDN in front, because the CDN reads the same headers.

## How it works: fresh, stale and 304

```text
1st     App ──GET /about──────────────────────────────────► Server
        App ◄── 200 + body
                Cache-Control: public, max-age=3600
                ETag: "abc"                     → the cache stores it

Within 3600s (FRESH)
        App ──GET /about──► [cache] answers right away, NO network
                            (DevTools shows "200 (from disk cache)")

After 3600s (STALE)
        App ──GET /about──► [cache] ──GET /about + If-None-Match: "abc"──► Server
                                      ◄── 304 Not Modified (no body) → reuse the stored copy, extend it
                                   or ◄── 200 + new body + ETag: "xyz" → replace it
```

There are two separate mechanisms:

1. **Freshness** (`max-age`): while the copy is fresh, there is no network call at all. It is the fastest, but users may see old data during that window.
2. **Revalidation** (`ETag` + `If-None-Match` → `304`): there is still a network call, but if nothing changed the server does not send the body again, which saves bandwidth.

The cache layer sends `If-None-Match` by itself; the app code never writes it.

## The server creates the ETag, the client only sends it back

```text
Server: hashes the content into an ETag ──► sends it: ETag: W/"1a2-xYz..."
Client: stores the ETag with the response ──► next time sends: If-None-Match: W/"1a2-xYz..."
Server: compares ──► match: 304 (no body), no match: 200 + new body + new ETag
```

The client never makes up an ETag; it returns exactly the string the server gave. Express does this out of the box:

- `res.json()` / `res.send()`: Express hashes the body into a weak ETag (`W/"<length>-<hash>"`). If the request has a matching `If-None-Match`, Express turns the response into a `304`. This only applies to `GET`/`HEAD` requests with a 2xx status.
- `express.static`: the ETag comes from the file size and modification time, plus a `Last-Modified` header.
- If you call `res.setHeader('ETag', '"v42"')` first, Express keeps your value.

One important limit: with automatic ETags, the handler still runs to the end (reads the DB, builds the JSON) before hashing. A `304` only saves sending the body. To also save the work, you must check `If-None-Match` **before** loading the data (see the example below).

## Common directives

| Directive                  | Meaning                                                                         |
| -------------------------- | ------------------------------------------------------------------------------- |
| `max-age=N`                | Fresh for N seconds, no need to ask the server                                  |
| `public`                   | Any cache may store it, including CDNs and shared proxies                       |
| `private`                  | Only the user's own device may store it, not a CDN (per-user data)              |
| `no-cache`                 | May be stored, but must be revalidated (ETag → 304) before every use            |
| `no-store`                 | Must not be stored anywhere (tokens, sensitive data)                            |
| `s-maxage=N`               | Like `max-age`, but only for CDNs and proxies                                   |
| `stale-while-revalidate=N` | After expiry, serve the old copy right away and refresh it in the background    |
| `immutable`                | Never changes, never revalidate (files with a hash in their name)               |

> `no-cache` does **not** mean "do not cache". It means "you may store it, but ask the server before every use". "Do not cache" is `no-store`.

When a response has no `Cache-Control` but has a `Last-Modified`, browsers and proxies may guess a lifetime on their own (heuristic caching). That is why APIs returning personal data should say `no-store` explicitly instead of leaving the header out.

## Vary: the easy one to miss

By default, a cache tells responses apart by URL only. If the content also depends on a request header, the server must list that header in `Vary`, so the cache keeps one copy per value.

Two examples of a missing `Vary`:

- An API returns content based on `Accept-Language`. The user switches language, but the browser keeps serving the old copy for the whole `max-age`, because the URL did not change.
- A multi-tenant API identifies the tenant by an `X-Tenant-Id` header and marks responses `public`. Once a CDN sits in front, tenant A can receive tenant B's data. That is a data leak.

The rule: list every header that actually changes the content, and nothing more. `Vary: User-Agent`, for instance, makes the cache nearly useless since every browser has a different value.

## Cache-Control sent by the client

This header exists too, but it means something else: the client **asks** the cache layer for something. For example, on pull-to-refresh the app sends `Cache-Control: no-cache` to skip the stored copy and get fresh data. It is optional, not a requirement for caching to work.

## HTTP cache vs. server-side cache (Redis)

|                              | HTTP cache                       | Redis cache                                   |
| ---------------------------- | -------------------------------- | --------------------------------------------- |
| Where it lives               | Client or CDN, outside the server | Inside the server infrastructure             |
| What it saves                | Network requests and bandwidth   | Database queries                              |
| Does the request reach the server? | No (while fresh)           | Yes, the server reads Redis instead of the DB |
| Controlled by                | Response headers                 | Server code                                   |

The two layers complement each other; one does not replace the other.

## Pros and cons

**Pros**

- **As fast as it gets**: a fresh response is served on the device, with no network latency.
- **Less server load and bandwidth**: fresh requests never reach the server, and a `304` carries no body.
- **Almost no client work**: browsers and iOS handle it, and the code calling the API stays the same.
- **Scales easily**: the same headers drive a CDN, with no extra code.
- **It is the HTTP standard**: every layer (browser, proxy, CDN) understands it the same way.

**Cons**

- **No way to take it back**: once a client stored a response with `max-age=3600`, the server cannot remove it. You can only wait for it to expire or change the URL.
- **Data may be stale** during `max-age`. Data that must always be current (maintenance flag, forced update) needs `no-cache`.
- **Depends on the client**: Android without a configured cache, Flutter and Node.js all ignore `max-age`.
- **Mistakes are costly**: a missing `Vary`, or `public` on personal data, can leak data through a CDN.
- **Hard to debug**: responses served from cache leave no server log, and Postman and curl have no cache to reproduce it.
- **Automatic ETags do not save work**: the server still builds the whole response before comparing.

## Integration example

Take a multi-tenant API (an `X-Tenant-Id` header) with multilingual content. Before writing code, pick a policy for each kind of data:

| Kind of data                                     | Cache-Control                                      | Vary                             |
| ------------------------------------------------ | -------------------------------------------------- | -------------------------------- |
| Config with a maintenance or forced-update flag  | `no-cache`                                         | `X-Tenant-Id`                    |
| Rarely changes (theme, categories)               | `public, max-age=300, stale-while-revalidate=3600` | `X-Tenant-Id`                    |
| Static content per language (about, terms)       | `public, max-age=3600`                             | `X-Tenant-Id`, `Accept-Language` |
| Per user                                         | `private, max-age=300`                             | `Authorization`                  |
| Tokens, personal data, admin pages               | `no-store`                                         |                                  |
| Error responses (4xx, 5xx)                       | `no-store`                                         |                                  |
| Files with a hash in their name                  | `public, max-age=31536000, immutable`              |                                  |

### Server (TypeScript + Express)

Keep the cache policy in one middleware instead of scattering `res.setHeader` calls across routes:

```ts
// src/middlewares/http-cache.ts
import { RequestHandler } from 'express'

// Every response depends on the tenant: a shared cache must never mix tenants
const TENANT_VARY = ['X-Tenant-Id']

/**
 * Cache-Control and Vary of a GET response, set before the handler
 */
export const httpCache =
  (cacheControl: string, vary: string[] = []): RequestHandler =>
  (req, res, next) => {
    res.setHeader('Cache-Control', cacheControl)
    res.vary([...TENANT_VARY, ...vary].join(', '))
    next()
  }

export const noStore: RequestHandler = (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  next()
}
```

Default the whole API to `no-store` and let cacheable routes override it. The error handler always resets `no-store`, so an error is never cached when a handler throws halfway:

```ts
// src/app.ts (Express 5: async errors reach the error handler)
import cors from 'cors'
import express, { ErrorRequestHandler } from 'express'
import { httpCache, noStore } from './middlewares/http-cache'

const app = express()

// Custom headers (X-Tenant-Id) trigger a CORS preflight: cache it 10 minutes
app.use(cors({ maxAge: 600 }))

// Fingerprinted file names never change
app.use('/assets', express.static('dist/assets', { maxAge: '1y', immutable: true }))

const api = express.Router()
api.use(noStore)

// Must always be fresh: revalidate every time, ETag makes it cheap
api.get('/config', httpCache('no-cache'), async (req, res) => {
  res.json(await getConfig(req.header('X-Tenant-Id')))
})

api.get(
  '/theme',
  httpCache('public, max-age=300, stale-while-revalidate=3600'),
  async (req, res) => {
    res.json(await getTheme(req.header('X-Tenant-Id')))
  }
)

api.get(
  '/about',
  httpCache('public, max-age=3600', ['Accept-Language']),
  async (req, res) => {
    const locale = req.acceptsLanguages('vi', 'en') || 'en'
    res.json(await getAbout(req.header('X-Tenant-Id'), locale))
  }
)

// Personal data: keeps the default no-store
api.get('/me', authenticate, async (req, res) => {
  res.json(await getProfile(req.user.id))
})

app.use('/api', api)

// An error must never be cached, even when the route set a public policy
const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  res.setHeader('Cache-Control', 'no-store')
  res.status(err.status ?? 500).json({ message: err.message })
}
app.use(errorHandler)
```

For heavy data that already has a version (for example a translation bundle that stores a hash on every edit), use that version as a strong ETag and compare it **before** loading the data. Express's `req.fresh` already handles every form of `If-None-Match` (lists of ETags, weak ETags, requests sent with `no-cache`):

```ts
api.get(
  '/translations/:locale',
  httpCache('public, max-age=300'),
  async (req, res) => {
    const tenantId = req.header('X-Tenant-Id')
    // Cheap: only reads the stored hash, not the bundle
    const version = await getTranslationVersion(tenantId, req.params.locale)
    res.setHeader('ETag', `"${version}"`)

    if (req.fresh) {
      res.status(304).end() // skip loading the bundle
      return
    }
    res.json(await getTranslationBundle(tenantId, req.params.locale))
  }
)
```

You can go one step further: the client calls `/api/translations/vi?v=<version>` and the server answers `public, max-age=31536000, immutable`. When the translations change, the version changes, so does the URL, and a stale copy can never be served.

### Client (JavaScript)

In the browser, there is nothing to do. The code calling the API stays the same; the browser stores responses, serves fresh copies and sends `If-None-Match` after expiry on its own:

```js
const headers = { 'X-Tenant-Id': tenantId, 'Accept-Language': 'en' }

// Within max-age: served by the browser cache, no network
const about = await fetch('/api/about', { headers }).then((res) => res.json())
```

When the browser revalidates by itself and gets a `304`, `fetch` still resolves with `res.status === 200` and the stored body, so your code never has to handle `304`.

The `cache` option of `fetch` is how the client asks the cache layer for something, for example on pull-to-refresh:

```js
// Skip the fresh copy and revalidate with the server (304 or 200)
await fetch('/api/about', { headers, cache: 'no-cache' })

// Ignore the cache and download again, then store the new response
await fetch('/api/about', { headers, cache: 'reload' })
```

Use versioned URLs for data cached forever:

```js
// /api/config is no-cache, so the version is always current
const { translationVersion } = await fetch('/api/config', { headers }).then(
  (res) => res.json()
)
// Immutable: the URL changes whenever the translations change
const messages = await fetch(
  `/api/translations/en?v=${translationVersion}`,
  { headers }
).then((res) => res.json())
```

Where there is no HTTP cache, such as Node.js, you have to keep the ETag and the body yourself. The cache key must include the headers listed in `Vary`, or you hit the exact data mix-up described above:

```js
// Node.js fetch has no HTTP cache: keep the ETag and the body ourselves
const cache = new Map()

export async function cachedJson(url, headers = {}) {
  // Same headers as the server's Vary
  const key = [url, headers['X-Tenant-Id'], headers['Accept-Language']].join('|')
  const cached = cache.get(key)

  const res = await fetch(url, {
    headers: cached ? { ...headers, 'If-None-Match': cached.etag } : headers
  })
  if (res.status === 304) return cached.data

  const data = await res.json()
  const etag = res.headers.get('ETag')
  if (res.ok && etag) cache.set(key, { etag, data })
  return data
}
```

This example only revalidates (it always calls the server and gets a `304` when nothing changed). For freshness too, also store the expiry time from `max-age` and return `data` directly while it is still valid.

## Testing

**A browser** is the only way to see the cache actually work. Open DevTools → Network, untick "Disable cache" and call the API twice. The second time, the Size column shows `(disk cache)` or `(memory cache)` and the server logs nothing. After expiry, the request carries `If-None-Match` and gets a `304`.

**curl** has no cache; use it to read headers and to try a `304` by hand:

```bash
URL=http://localhost:3000/api/about

# Cache-Control, ETag and Vary of the response
curl -sI $URL -H 'X-Tenant-Id: t1' -H 'Accept-Language: en'

# Revalidation: expect 304
ETAG=$(curl -sI $URL -H 'X-Tenant-Id: t1' | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\r')
curl -s -o /dev/null -w '%{http_code}\n' $URL -H 'X-Tenant-Id: t1' -H "If-None-Match: $ETAG"

# Personal data: expect no-store
curl -sI http://localhost:3000/api/me -H 'Authorization: Bearer ...' | grep -i cache-control
```

**Postman** has no cache either, and it has a trap: by default it adds `Cache-Control: no-cache` to every request. Express always treats a request with `no-cache` as needing a fresh response, so you get a `200` even with a correct `If-None-Match`. Turn it off under Settings → General → "Send no-cache header", then add an `If-None-Match` header yourself (paste the whole string, including `W/` and the quotes) to see the `304`. You can automate it in the Scripts → Post-response tab:

```js
pm.test('has cache headers', () => {
  pm.response.to.have.header('Cache-Control')
  pm.response.to.have.header('ETag')
})
if (pm.response.code === 200) {
  pm.collectionVariables.set('etag_about', pm.response.headers.get('ETag'))
}
```

A second request sends `If-None-Match: {{etag_about}}` and checks `pm.response.to.have.status(304)`.

## Summary

- The server only gives instructions through `Cache-Control`; the client's cache layer or a CDN does the storing. The client does not need to configure a header, it just needs a cache layer.
- `max-age` avoids the network call, `ETag` + `304` avoids resending the body. The server creates the ETag.
- `no-cache` means "revalidate before use"; `no-store` is what means "do not store".
- List every relevant header in `Vary`, and default to `no-store` for personal data and error responses.
- Check real caching in a browser; Postman and curl are only for reading headers.
