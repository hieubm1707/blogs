---
title: 'Rate limiting với Redis'
date: 2024-11-06
---
API public nào rồi cũng gặp client gửi nhiều request hơn mức cần: script dò mật khẩu, bot spam gửi OTP, hay hệ thống đối tác bị kẹt trong vòng retry. Bài này mình ghi lại mấy thứ mình thấy cần nắm khi làm rate limit: chọn thuật toán nào, vì sao nên để state trên Redis, và đặt chính sách cho từng loại endpoint ra sao.

---

## Vì sao cần và đặt ở đâu

Rate limit giúp chặn mấy chuyện khá quen: brute force login, bot cào dữ liệu, kẻ xấu gọi `/otp/send` liên tục để đốt tiền SMS, hay một khách hàng gọi quá nhiều làm chậm API của tất cả mọi người. Nó cũng bảo vệ các thứ phía sau như database, cổng thanh toán, cụm search.

Nó không phải là lớp chống DDoS. Một đợt tấn công lớn làm nghẽn mạng từ trước khi request đến được Node, phần đó là việc của CDN hoặc WAF.

Mình thường chia làm hai tầng:

- **Ở edge** (CDN, nginx `limit_req`): giới hạn thô theo IP, chặn rác trước khi nó tốn tài nguyên của app.
- **Trong app**: các luật cụ thể như "5 lần login sai cho account này" hay "60 request mỗi phút cho gói free". Chỉ app mới biết người gọi là ai nên mấy luật này phải nằm ở đây.

## Các thuật toán

**Fixed window** đếm request theo từng khung cố định (12:00:00 đến 12:00:59, rồi 12:01:00...), hết khung thì reset. Mỗi request chỉ cần một lệnh `INCR`, rẻ nhất. Điểm yếu nằm ở ranh giới: với giới hạn 100 request mỗi phút, client có thể gửi 100 request lúc 12:00:59 và thêm 100 lúc 12:01:00, tức 200 request trong vòng 2 giây.

**Sliding window log** lưu timestamp của từng request vào một sorted set, rồi chỉ đếm những request nằm trong khoảng thời gian gần nhất. Chính xác tuyệt đối nhưng tốn bộ nhớ, vì request nào cũng thành một entry.

**Sliding window counter** giữ hai bộ đếm (khung hiện tại và khung trước), rồi ước lượng bằng trọng số. Ví dụ đang ở 25% khung hiện tại, khung trước có 80 request, khung này có 30, thì số đã dùng là `80 × 0.75 + 30 = 90`. Cách này giả định request của khung trước rải đều, không chính xác tuyệt đối nhưng đủ sát, và mất luôn cái burst ở ranh giới.

**Token bucket**: mỗi client có một cái xô chứa tối đa `capacity` token, được nạp lại `rate` token mỗi giây. Mỗi request lấy một token, xô rỗng thì trả `429`. Cách này cho phép burst ngắn mà vẫn giữ trung bình dài hạn, hợp với app mobile hay bắn vài request cùng lúc khi mở màn hình.

GCRA là một biến thể của leaky bucket, mỗi key chỉ lưu một con số. Module `redis-cell` cài sẵn thuật toán này.

| Thuật toán             | State mỗi key    | Độ chính xác          | Hợp với                        |
| ---------------------- | ---------------- | --------------------- | ------------------------------ |
| Fixed window           | 1 bộ đếm         | Gấp đôi ở ranh giới   | Giới hạn thô, quota theo ngày  |
| Sliding window log     | 1 entry/request  | Chính xác             | Giới hạn nhỏ cần chặt          |
| Sliding window counter | 3 con số         | Xấp xỉ, khá sát       | Phần lớn giới hạn API          |
| Token bucket           | 2 con số         | Chính xác theo mô hình | Client hay burst               |

Mặc định mình dùng sliding window counter. Cần cho burst thì dùng token bucket.

## Nhiều instance thì state phải nằm trên Redis

Đếm bằng một `Map` trong memory chỉ đúng khi app chạy một process. Chạy nhiều instance thì mỗi cái đếm riêng:

```text
                ┌──► instance A   đếm 100/100
client ──► LB ──┼──► instance B   đếm 100/100
                └──► instance C   đếm 100/100
                giới hạn thực tế: 300 chứ không phải 100
```

PM2 cluster 4 worker thì giới hạn thật gấp 4 lần, mỗi lần deploy bộ đếm lại về 0. Vì vậy state cần nằm ở chỗ dùng chung, và Redis là lựa chọn quen thuộc.

Đưa lên Redis rồi vẫn còn một lỗi hay gặp: `GET` ra kiểm tra rồi mới `INCR`. Hai instance cùng đọc được 99, cùng thấy chưa tới 100, cùng cho qua. Bước kiểm tra và bước cập nhật phải atomic. Với fixed window thì chỉ cần `INCR` trước rồi so sánh giá trị nó trả về. Logic nhiều bước hơn thì dùng Lua script, vì Redis chạy script atomic, không lệnh nào chen vào giữa được. Đây là sliding window counter rút gọn:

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

Script lấy giờ từ `TIME` của Redis chứ không truyền `Date.now()` từ app vào, để các server có lệch đồng hồ một chút cũng không ảnh hưởng. State của một client nằm gọn trong một key, nên chạy trên Redis Cluster cũng không bị lỗi `CROSSSLOT`. Với ioredis, mình đăng ký script bằng `defineCommand` rồi gọi như một lệnh bình thường.

## Trả 429 kèm Retry-After

Bị chặn thì trả `429 Too Many Requests` kèm header `Retry-After` (số giây cần chờ). Client tử tế sẽ dựa vào đó để biết khi nào thử lại. Middleware chỉ cần vài dòng:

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

Có thêm các header kiểu `RateLimit` / `RateLimit-Policy`, nhưng chúng vẫn đang là draft của IETF và đã đổi cú pháp vài lần. Thứ client nên dựa vào là `Retry-After`.

Về key, nên dùng danh tính rõ nhất mình có: API key, user id, account đang login, số điện thoại nhận OTP. IP chỉ là phương án cuối cho request chưa đăng nhập, và có hai chỗ hay sai. Một là quên set `trust proxy` khi đứng sau load balancer: lúc đó `req.ip` của mọi client đều là IP của load balancer, nên tất cả dùng chung một bucket và bị chặn cùng lúc. Hai là set `trust proxy` thành `true`: client tự gửi `X-Forwarded-For` giả thì mỗi request lại có một bucket mới. Hãy set đúng số proxy đứng trước app, ví dụ `app.set('trust proxy', 1)`.

## Một vài chính sách hay dùng

**Login:** một giới hạn theo IP (chặn một IP thử nhiều account) và một giới hạn theo account (chặn nhiều IP thử cùng một account). Có thể thêm khoá tăng dần sau vài lần sai: 30 giây, 60 giây, 120 giây... Mình khoá theo cặp account + IP, vì nếu chỉ khoá theo account thì ai cũng có thể cố tình nhập sai để khoá tài khoản người khác.

**OTP:** mỗi SMS là tiền thật, nên mình xếp nhiều lớp: theo IP, theo số điện thoại, một mức trần toàn hệ thống mỗi ngày, và cooldown "một SMS mỗi 60 giây cho mỗi số". Cooldown thì không cần thuật toán gì, chỉ một lệnh `SET otp:cooldown:<phone> 1 EX 60 NX`: set được là gửi, không set được là đang trong cooldown.

**API theo gói:** giới hạn lấy theo gói của client ở mỗi request, nên nâng gói là có hiệu lực ngay.

```ts
const PER_MINUTE = { free: 60, pro: 600, enterprise: 6000 }

const perPlan = rateLimit({
  name: 'api-minute',
  windowMs: 60_000,
  limit: (req) => PER_MINUTE[req.apiClient.plan],
  key: (req) => `client:${req.apiClient.id}`
})
```

Quota dùng để tính tiền ("10.000 lần gọi mỗi tháng") thì vẫn nên đếm thêm ở database. Redis để chặn, không phải để làm hoá đơn.

## Khi Redis chết

Phải quyết định trước: Redis lỗi thì cho request qua (fail open) hay chặn lại (fail closed). Mình chọn theo từng endpoint:

| Endpoint                   | Redis lỗi thì     | Lý do                                                 |
| -------------------------- | ----------------- | ----------------------------------------------------- |
| API chung, search          | Fail open         | Limiter lỗi không nên kéo sập cả API                  |
| Login, OTP, reset mật khẩu | Fail closed (503) | Để brute force hay đốt tiền SMS thoải mái còn tệ hơn  |
| API của khách trả tiền     | Fail open + alert | Khách trả tiền để API luôn sẵn sàng                   |

Fail open chỉ có tác dụng khi limiter lỗi nhanh. Mặc định ioredis xếp lệnh vào hàng đợi trong lúc reconnect, Redis chết là mọi request treo ở limiter. Nên mình tạo một connection riêng cho limiter với `enableOfflineQueue: false` và `commandTimeout` khoảng 100 ms.

## Khi nào dùng thư viện là đủ

Với phần lớn trường hợp, `express-rate-limit` cộng `rate-limit-redis` là đủ:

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

Thư viện lo sẵn `Retry-After`, header, gom IPv6 theo subnet và cảnh báo khi `trust proxy` sai. Store Redis đếm theo fixed window, nên ở ranh giới vẫn có thể lọt gấp đôi giới hạn. Với một mức trần chung cho cả API thì chuyện này không đáng lo.

## Mình sẽ chọn thế nào

- **Chỉ cần một mức trần chung cho API:** `express-rate-limit` + `rate-limit-redis`, vài phút là xong.
- **Login, OTP, những chỗ giới hạn nhỏ và phải chặt:** tự viết Lua script như ở trên, cộng thêm cooldown bằng `SET NX EX`.
- **Client hay gửi dồn một lúc:** token bucket.
- **Chạy nhiều instance:** đừng đếm trong memory.

Ở edge thì giới hạn thô theo IP, trong app thì giới hạn theo user hoặc account. Fail open hay fail closed quyết định riêng cho từng endpoint, và lúc bị chặn thì luôn trả kèm `Retry-After`.
