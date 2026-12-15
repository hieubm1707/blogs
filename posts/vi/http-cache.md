---
title: 'HTTP Cache: nguyên lý hoạt động và cách tích hợp'
date: 2024-01-17
---
Khi tìm hiểu cách áp dụng HTTP cache cho một backend Express, câu hỏi đầu tiên của mình là: server gọi `res.setHeader('Cache-Control', 'public, max-age=3600')` rồi thì client có phải cấu hình gì mới cache được không? Câu trả lời là không, và để hiểu vì sao thì cần nắm rõ **ai lưu cache, ai ra lệnh**. Bài này ghi lại nguyên lý hoạt động, ưu nhược điểm và một ví dụ tích hợp với server TypeScript (Express) và client JavaScript.

---

## Ai lưu cache, ai ra lệnh

```text
App code ──► [ HTTP cache của client ] ──► [ CDN / proxy ] ──► Server (Express)
              browser cache,               Cloudflare,         res.setHeader('Cache-Control', ...)
              URLSession cache,            nginx proxy_cache   = chỉ dẫn cho các lớp bên trái
              OkHttp Cache
```

- **Server không lưu gì cả.** Nó chỉ gắn kèm chỉ dẫn vào response, ví dụ "được giữ response này 3600 giây, ai giữ cũng được".
- **Lớp cache** (nằm trong thư viện HTTP của client, hoặc ở CDN) mới là nơi lưu response và quyết định lần sau có cần gọi server không.
- **Code của app không biết gì.** Nó vẫn gọi `fetch('/api/about')` như bình thường, còn lớp cache tự trả kết quả nếu còn hạn.

Vì vậy client không cần "cấu hình Cache-Control". Điều kiện thật sự là phía client **có một lớp HTTP cache được bật**. Nếu không có lớp nào đọc header, `Cache-Control` không có tác dụng gì.

### Client nào có sẵn lớp cache

| Client                                  | Có HTTP cache sẵn không                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| Trình duyệt (web)                       | ✅ Tự động, không cần làm gì                                                               |
| iOS `URLSession` / Alamofire            | ✅ Có `URLCache.shared` mặc định, nhưng dung lượng nhỏ nên response quá lớn sẽ không được lưu |
| Android OkHttp / Retrofit               | ❌ Phải bật: `OkHttpClient.Builder().cache(Cache(dir, 10L * 1024 * 1024))`                  |
| Flutter `http` / Dio                    | ❌ Cần thêm plugin như `dio_cache_interceptor`                                              |
| Node.js `fetch` / axios                 | ❌ Không có                                                                                 |
| Postman, curl                           | ❌ Không có, mỗi lần gửi đều gọi thẳng server                                               |

Với client không có lớp cache, header vẫn có ích nếu sau này đặt CDN phía trước, vì CDN cũng đọc chính header đó.

## Nguyên lý: fresh, stale và 304

```text
Lần 1   App ──GET /about──────────────────────────────────► Server
        App ◄── 200 + body
                Cache-Control: public, max-age=3600
                ETag: "abc"                     → lớp cache lưu lại

Trong 3600s (FRESH)
        App ──GET /about──► [cache] trả luôn, KHÔNG gọi mạng
                            (DevTools hiện "200 (from disk cache)")

Sau 3600s (STALE)
        App ──GET /about──► [cache] ──GET /about + If-None-Match: "abc"──► Server
                                      ◄── 304 Not Modified (không body) → dùng lại bản cũ, gia hạn
                                  hoặc ◄── 200 + body mới + ETag: "xyz" → thay bằng bản mới
```

Có hai cơ chế khác nhau:

1. **Freshness** (`max-age`): còn hạn thì không gọi mạng. Nhanh nhất, nhưng người dùng có thể thấy dữ liệu cũ trong khoảng thời gian đó.
2. **Revalidation** (`ETag` + `If-None-Match` → `304`): vẫn phải gọi mạng, nhưng nếu dữ liệu không đổi thì server không gửi lại body, tiết kiệm băng thông.

`If-None-Match` do lớp cache tự gửi, code của app không phải viết.

## ETag do server tạo, client chỉ gửi lại

```text
Server: tạo ETag từ nội dung ──► gửi kèm response: ETag: W/"1a2-xYz..."
Client: lưu ETag cùng response ──► lần sau gửi lại: If-None-Match: W/"1a2-xYz..."
Server: so sánh ──► khớp thì trả 304 (không body), khác thì trả 200 + body mới + ETag mới
```

Client không tự tạo ETag, nó chỉ gửi lại đúng chuỗi server đã đưa. Với Express, phần này có sẵn:

- `res.json()` / `res.send()`: Express băm body ra một ETag yếu (`W/"<độ dài>-<hash>"`). Nếu request có `If-None-Match` khớp, Express tự đổi response thành `304`. Việc này chỉ áp dụng cho request `GET`/`HEAD` có status 2xx.
- `express.static`: ETag lấy từ kích thước và thời điểm sửa file, kèm thêm `Last-Modified`.
- Nếu bạn tự gọi `res.setHeader('ETag', '"v42"')` trước, Express giữ nguyên giá trị của bạn.

Một giới hạn quan trọng: với ETag tự động, handler vẫn chạy hết (đọc DB, dựng JSON) rồi mới băm. Khi trả `304`, server chỉ tiết kiệm được việc gửi body. Muốn tiết kiệm cả phần xử lý thì phải kiểm tra `If-None-Match` **trước khi** load dữ liệu (xem ví dụ ở dưới).

## Các directive hay dùng

| Directive                  | Ý nghĩa                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `max-age=N`                | Còn mới trong N giây, không cần hỏi server                                               |
| `public`                   | Mọi cache được lưu, kể cả CDN và proxy dùng chung                                        |
| `private`                  | Chỉ cache trên thiết bị người dùng được lưu, CDN thì không (dữ liệu riêng của user)      |
| `no-cache`                 | Được lưu, nhưng phải hỏi lại server (ETag → 304) trước mỗi lần dùng                      |
| `no-store`                 | Không được lưu ở đâu cả (token, dữ liệu nhạy cảm)                                        |
| `s-maxage=N`               | Như `max-age` nhưng chỉ áp dụng cho CDN và proxy                                         |
| `stale-while-revalidate=N` | Hết hạn rồi vẫn trả bản cũ ngay, đồng thời cập nhật ngầm phía sau                        |
| `immutable`                | Không bao giờ đổi, không cần hỏi lại (file có hash trong tên)                            |

> `no-cache` **không** có nghĩa là "cấm cache". Nó có nghĩa là "được lưu, nhưng lần nào dùng cũng phải hỏi lại server". Cấm cache là `no-store`.

Nếu response không có `Cache-Control` nhưng có `Last-Modified`, trình duyệt và proxy được phép tự đoán thời gian lưu (heuristic caching). Vì vậy API trả dữ liệu cá nhân nên ghi rõ `no-store` thay vì để trống.

## Vary: cái bẫy dễ bỏ sót

Mặc định, cache phân biệt các response chỉ dựa vào URL. Nếu nội dung còn phụ thuộc vào một header của request, server phải khai báo header đó trong `Vary`, để cache lưu mỗi giá trị một bản.

Hai ví dụ khi thiếu `Vary`:

- API trả nội dung theo `Accept-Language`. Người dùng đổi ngôn ngữ, nhưng trình duyệt vẫn trả bản cũ trong suốt `max-age`, vì URL không đổi.
- API nhiều tenant phân biệt bằng header `X-Tenant-Id`, response đánh dấu `public`. Khi đặt CDN phía trước, tenant A có thể nhận dữ liệu của tenant B. Đây là rò rỉ dữ liệu.

Quy tắc: ghi đủ những header thực sự ảnh hưởng đến nội dung, và không ghi thừa. Ví dụ `Vary: User-Agent` gần như làm cache vô dụng vì mỗi trình duyệt một giá trị.

## Cache-Control do client gửi

Header này có tồn tại nhưng mang nghĩa khác: client **yêu cầu** lớp cache. Ví dụ khi người dùng kéo để làm mới, app gửi `Cache-Control: no-cache` để bỏ qua bản đang lưu và lấy dữ liệu mới. Đây là tuỳ chọn, không phải điều kiện để cache hoạt động.

## HTTP cache khác gì cache phía server (Redis)

|                              | HTTP cache                     | Redis cache                                  |
| ---------------------------- | ------------------------------ | -------------------------------------------- |
| Lưu ở đâu                    | Client hoặc CDN, ngoài server  | Trong hạ tầng server                         |
| Tiết kiệm gì                 | Request mạng và băng thông     | Truy vấn DB                                  |
| Request có tới server không  | Không (nếu còn fresh)          | Có, server vẫn chạy và đọc Redis thay vì DB  |
| Điều khiển bằng              | Header của response            | Code của server                              |

Hai lớp này bổ trợ nhau, không thay thế nhau.

## Ưu và nhược điểm

**Ưu điểm**

- **Nhanh nhất có thể**: response còn fresh được trả ngay trên thiết bị, không có độ trễ mạng.
- **Giảm tải server và băng thông**: request fresh không tới server, còn `304` không mang body.
- **Gần như không tốn công ở client**: trình duyệt và iOS tự làm, code gọi API không đổi.
- **Mở rộng dễ**: cùng một header dùng được cho CDN, không cần viết thêm code.
- **Là chuẩn HTTP**: mọi lớp (trình duyệt, proxy, CDN) hiểu giống nhau.

**Nhược điểm**

- **Không thu hồi được**: khi client đã lưu với `max-age=3600`, server không có cách nào xoá bản đó. Chỉ có thể chờ hết hạn hoặc đổi URL.
- **Dữ liệu có thể cũ** trong suốt khoảng `max-age`. Dữ liệu cần luôn mới (cờ bảo trì, force update) phải dùng `no-cache`.
- **Phụ thuộc client**: Android chưa bật cache, Flutter, Node.js đều bỏ qua `max-age`.
- **Sai thì hậu quả nặng**: thiếu `Vary` hoặc đánh dấu `public` cho dữ liệu cá nhân có thể làm lộ dữ liệu qua CDN.
- **Khó debug**: request được trả từ cache không để lại log ở server, còn Postman và curl không có cache để mô phỏng.
- **ETag tự động không giảm việc xử lý**: server vẫn dựng toàn bộ response rồi mới so sánh.

## Ví dụ tích hợp

Giả sử một API nhiều tenant (header `X-Tenant-Id`), có nội dung đa ngôn ngữ. Trước khi viết code, chọn chính sách cho từng loại dữ liệu:

| Loại dữ liệu                                     | Cache-Control                                      | Vary                            |
| ------------------------------------------------ | -------------------------------------------------- | ------------------------------- |
| Config có cờ bảo trì, force update               | `no-cache`                                         | `X-Tenant-Id`                   |
| Ít thay đổi (theme, danh mục)                    | `public, max-age=300, stale-while-revalidate=3600` | `X-Tenant-Id`                   |
| Nội dung tĩnh theo ngôn ngữ (giới thiệu, điều khoản) | `public, max-age=3600`                         | `X-Tenant-Id`, `Accept-Language` |
| Theo từng người dùng                             | `private, max-age=300`                             | `Authorization`                 |
| Token, dữ liệu cá nhân, trang admin              | `no-store`                                         |                                 |
| Response lỗi (4xx, 5xx)                          | `no-store`                                         |                                 |
| File có hash trong tên                           | `public, max-age=31536000, immutable`              |                                 |

### Server (TypeScript + Express)

Gom chính sách cache vào một middleware thay vì gọi `res.setHeader` rải rác trong từng route:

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

Mặc định `no-store` cho toàn bộ API, route nào muốn cache thì tự ghi đè. Error handler luôn đặt lại `no-store` để response lỗi không bị cache khi handler throw giữa chừng:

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

Với dữ liệu nặng có sẵn một mã phiên bản (ví dụ bộ bản dịch, lưu kèm hash mỗi khi sửa), dùng chính mã đó làm ETag mạnh và so sánh **trước khi** load dữ liệu. `req.fresh` của Express đã xử lý đủ các trường hợp của `If-None-Match` (danh sách nhiều ETag, ETag yếu, request gửi `no-cache`):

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

Có thể làm mạnh hơn nữa: client gọi `/api/translations/vi?v=<version>`, server trả `public, max-age=31536000, immutable`. Khi bản dịch đổi thì version đổi, URL đổi, nên không bao giờ dính bản cũ.

### Client (JavaScript)

Trên trình duyệt, không cần làm gì. Code gọi API vẫn như cũ, trình duyệt tự lưu, tự trả bản fresh và tự gửi `If-None-Match` khi hết hạn:

```js
const headers = { 'X-Tenant-Id': tenantId, 'Accept-Language': 'vi' }

// Within max-age: served by the browser cache, no network
const about = await fetch('/api/about', { headers }).then((res) => res.json())
```

Khi trình duyệt tự revalidate và nhận `304`, `fetch` vẫn trả về `res.status === 200` kèm body đã lưu, code không phải xử lý `304`.

Tuỳ chọn `cache` của `fetch` là cách client gửi yêu cầu cho lớp cache, ví dụ khi người dùng kéo để làm mới:

```js
// Skip the fresh copy and revalidate with the server (304 or 200)
await fetch('/api/about', { headers, cache: 'no-cache' })

// Ignore the cache and download again, then store the new response
await fetch('/api/about', { headers, cache: 'reload' })
```

Dùng URL có version cho dữ liệu được cache vĩnh viễn:

```js
// /api/config is no-cache, so the version is always current
const { translationVersion } = await fetch('/api/config', { headers }).then(
  (res) => res.json()
)
// Immutable: the URL changes whenever the translations change
const messages = await fetch(
  `/api/translations/vi?v=${translationVersion}`,
  { headers }
).then((res) => res.json())
```

Ở môi trường không có HTTP cache như Node.js, phải tự lưu ETag và body. Lưu ý khoá cache phải gồm các header trong `Vary`, nếu không sẽ gặp đúng lỗi trộn dữ liệu ở trên:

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

Ví dụ này chỉ làm revalidation (luôn gọi server, nhận `304` nếu không đổi). Nếu cần cả freshness, lưu thêm thời điểm hết hạn từ `max-age` và trả luôn `data` khi còn hạn.

## Kiểm tra

**Trình duyệt** là cách duy nhất thấy cache thật sự hoạt động. Mở DevTools → Network, bỏ tick "Disable cache", gọi API hai lần. Lần thứ hai, cột Size hiện `(disk cache)` hoặc `(memory cache)` và server không ghi log request đó. Khi hết hạn, request có `If-None-Match` và nhận về `304`.

**curl** không có cache, chỉ dùng để xem header và thử `304` bằng tay:

```bash
URL=http://localhost:3000/api/about

# Cache-Control, ETag and Vary of the response
curl -sI $URL -H 'X-Tenant-Id: t1' -H 'Accept-Language: vi'

# Revalidation: expect 304
ETAG=$(curl -sI $URL -H 'X-Tenant-Id: t1' | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\r')
curl -s -o /dev/null -w '%{http_code}\n' $URL -H 'X-Tenant-Id: t1' -H "If-None-Match: $ETAG"

# Personal data: expect no-store
curl -sI http://localhost:3000/api/me -H 'Authorization: Bearer ...' | grep -i cache-control
```

**Postman** cũng không có cache, và có một cái bẫy: mặc định nó gửi kèm `Cache-Control: no-cache` trong mọi request. Express luôn coi request có `no-cache` là cần trả bản mới, nên dù `If-None-Match` đúng bạn vẫn nhận `200`. Tắt ở Settings → General → "Send no-cache header", rồi tự thêm header `If-None-Match` (dán nguyên chuỗi, kể cả `W/` và dấu nháy) để thấy `304`. Có thể tự động hoá trong tab Scripts → Post-response:

```js
pm.test('has cache headers', () => {
  pm.response.to.have.header('Cache-Control')
  pm.response.to.have.header('ETag')
})
if (pm.response.code === 200) {
  pm.collectionVariables.set('etag_about', pm.response.headers.get('ETag'))
}
```

Request thứ hai gửi `If-None-Match: {{etag_about}}` và kiểm tra `pm.response.to.have.status(304)`.

## Tóm tắt

- Server chỉ ra chỉ dẫn qua `Cache-Control`, còn lớp cache của client hoặc CDN mới là nơi lưu. Client không cần cấu hình header, chỉ cần có lớp cache.
- `max-age` tránh gọi mạng, `ETag` + `304` tránh gửi lại body. ETag do server tạo.
- `no-cache` là "hỏi lại trước khi dùng", `no-store` mới là "cấm lưu".
- Khai báo đủ `Vary`, mặc định `no-store` cho dữ liệu cá nhân và response lỗi.
- Kiểm tra cache thật bằng trình duyệt; Postman và curl chỉ dùng để xem header.
