---
title: 'Distributed lock và cache stampede với Redis'
date: 2025-05-14
---
Cache giúp API nhanh hơn, nhưng cũng sinh ra vài lỗi khá khó chịu: dữ liệu cũ nằm lì trong cache, hay một key nóng hết hạn kéo cả database xuống theo. Bài này mình ghi lại mấy điểm cần để ý khi dùng cache với Redis, cách chặn cache stampede, và khi nào nên dùng Redis lock, khi nào không.

---

## Cache-aside và chuyện invalidate

Cache-aside là cách phổ biến nhất: đọc Redis trước, miss thì query database rồi ghi lại vào Redis. Redis không biết gì về database, mọi thứ do app tự lo. Phần đọc khá đơn giản:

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

Phần dễ sai nằm ở lúc dữ liệu thay đổi.

**Khi ghi thì xoá key, đừng ghi giá trị mới vào cache.** Hai request cùng sửa giá, commit theo thứ tự 120 rồi 130, nhưng lệnh `SET` tới Redis lại theo thứ tự ngược lại. Kết quả là cache giữ giá 120 đến hết TTL. Xoá key thì không gặp chuyện thứ tự này, reader tiếp theo sẽ load đúng bản đã commit.

**Xoá sau khi commit.** Nếu xoá trước, trong lúc transaction chưa commit, reader nào miss vào giữa cũng đọc row cũ và ghi ngược nó vào cache. Xoá sau commit rồi vẫn còn một khe hẹp:

```text
Reader A                        Writer B                    Redis
GET product:42 -> miss
SELECT -> price 100 (old row)
                                UPDATE price = 120; COMMIT
                                DEL product:42              (empty)
SET product:42 = price 100 ───────────────────────────────► stale until TTL
```

Trường hợp này hiếm, chỉ xảy ra khi A bị chậm đúng lúc (GC pause, mạng lag). Có hai cách giảm thiểu khá rẻ: xoá thêm một lần nữa sau khoảng một giây (delayed double delete), và key nào cũng phải có TTL. TTL là lưới an toàn cuối cùng, có gì lọt qua thì cũng chỉ sai đến lúc hết hạn.

**TTL nên có jitter.** Các key được ghi cùng lúc (warm cache sau deploy, import hàng loạt) sẽ hết hạn cùng lúc và miss cùng một lượt. Cộng thêm ngẫu nhiên 0 đến 10% vào TTL như `withJitter()` ở trên là đủ dàn chúng ra.

**Cache luôn cả kết quả không tìm thấy.** Request tới id không tồn tại thì lần nào cũng miss và lần nào cũng chạm database. Một con bot quét id tuần tự là đủ biến cache thành vô dụng (cache penetration). Đoạn code trên cache luôn giá trị `null` với TTL ngắn, 30 giây. Khi tạo bản ghi mới thì nhớ xoá key tương ứng, để giá trị `null` cũ không che mất nó.

## Cache stampede

Stampede xảy ra khi một key đang nóng hết hạn (hoặc vừa bị xoá) và rất nhiều request cùng miss trong cùng một khoảnh khắc. Tất cả cùng chạy một câu query vào database, database chậm lại, query lâu hơn, nên lại càng có thêm request miss trước khi ai đó kịp ghi lại cache. Query càng nặng (trang danh mục có join, count) thì càng dễ sập theo kiểu này.

Có bốn cách hay dùng, và kết hợp được với nhau.

**Singleflight trong process.** Trong một process Node, các lần miss đồng thời của cùng một key dùng chung một promise. Không cần Redis, không cần lock:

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

Bọc nhánh miss của `getProduct()` vào đây thì 2.000 query còn 1 query mỗi instance. Chạy 10 instance thì database thấy 10 query, thường vẫn ổn. Nhớ đặt timeout cho query (`statement_timeout` trong Postgres), vì một lần load bị treo sẽ kéo tất cả request đang chờ treo theo.

**Redis lock.** Khi một query mỗi instance vẫn là quá nhiều (báo cáo nặng, gọi API bên thứ ba chậm), dùng một lock ngắn trên Redis để chỉ một instance trong cả cluster load, các instance còn lại chờ một chút rồi đọc lại cache. Cái giá là latency do phải polling.

**Stale-while-revalidate.** Lưu thêm một mốc soft expiry ngay trong giá trị, còn TTL thật của key thì dài hơn nhiều. Quá soft expiry thì vẫn trả giá trị cũ ngay, và một request (giành được một key `SET NX` ngắn) làm mới ở background. Request bình thường không bao giờ phải chờ database, đổi lại người dùng có thể thấy dữ liệu cũ thêm một chu kỳ làm mới. Ý tưởng giống directive `stale-while-revalidate` trong bài [HTTP caching](/vi/posts/http-cache).

**Hết hạn sớm theo xác suất (XFetch).** Mỗi reader tự quyết định ngẫu nhiên có làm mới sớm hay không, xác suất tăng dần khi càng gần lúc hết hạn. Thường chỉ một request làm mới trước, và không ai gặp miss. Điều kiện làm mới là `now - δ * β * ln(random()) >= expiry`, với `δ` là thời gian lần load gần nhất và `β` mặc định bằng 1. Không cần lock, nhưng phải lưu thêm `δ` và expiry trong giá trị.

| Cách                   | Chặn giữa các instance        | Reader phải chờ        | Trả dữ liệu cũ    |
| ---------------------- | ----------------------------- | ---------------------- | ----------------- |
| Singleflight           | Không, mỗi instance 1 query   | Có, khi miss           | Không             |
| Redis lock             | Có                            | Có, polling            | Không             |
| Stale-while-revalidate | Có                            | Chỉ khi key mất hẳn    | Có, trong giới hạn |
| XFetch                 | Phần lớn                      | Chỉ người làm mới sớm  | Không             |

Với dữ liệu đọc nhiều như trang sản phẩm, mình mặc định dùng singleflight cộng stale-while-revalidate, TTL nào cũng có jitter. Redis lock chỉ dùng khi lần load thật sự đắt.

## Viết Redis lock cho đúng

Lock trên Redis là một key chỉ tồn tại khi có người giữ: `SET key token NX PX ttl`. `NX` để chỉ một client set được, `PX` để client crash thì lock tự hết hạn, còn `token` ngẫu nhiên để biết lock đang thuộc về ai.

Lỗi hay gặp nhất là release bằng một lệnh `DEL` trơn. Việc của A chạy lâu hơn TTL, lock hết hạn, B lấy được lock, rồi A làm xong và `DEL` mất lock của B. Release phải kiểm tra token rồi mới xoá, và hai bước này phải atomic, nên mình dùng Lua script:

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

Với việc chạy lâu, có thể thêm một watchdog gia hạn lock định kỳ (cũng là Lua script kiểm tra token rồi `PEXPIRE`). Có điều watchdog chạy chung event loop với công việc, event loop bị chặn thì nó cũng đứng luôn.

## Giới hạn của Redis lock

Viết đúng như trên thì Redis lock vẫn có lúc bị hai client cùng giữ. Client 1 lấy lock rồi bị GC pause 15 giây, lock hết hạn, client 2 lấy lock và ghi dữ liệu. Client 1 chạy tiếp, vẫn tin mình đang giữ lock và cũng ghi. Pause có thể đến từ GC, container bị giới hạn CPU, hay mạng trễ. Redis failover cũng gây ra chuyện tương tự, vì replication là bất đồng bộ: lock vừa ghi lên primary chưa kịp sang replica thì replica đã được promote.

Martin Kleppmann đề xuất cách sửa là fencing token: mỗi lần lấy lock trả về một số tăng dần, client gửi số đó kèm mỗi lần ghi, và nơi lưu trữ từ chối những lần ghi có token nhỏ hơn token nó đã thấy (kiểu `WHERE fence < $3`). Nhưng lúc này thứ giữ cho dữ liệu đúng là câu lệnh ghi có điều kiện trong database, Redis chỉ giúp giảm số lần va chạm.

Redlock (lock trên 5 Redis độc lập) sửa được chuyện failover nhưng không sửa được chuyện pause, và cũng không có fencing token. Mình không dùng nó.

Nên trước khi thêm lock, mình tự hỏi: nếu hai bên cùng chạy thì sao? Nếu chỉ tốn thêm một query hay một lời gọi API trùng (làm mới cache, cron job chạy trên nhiều replica), Redis lock là đủ. Nếu hậu quả là bán vượt tồn kho, trừ tiền hai lần, đặt phòng trùng, thì việc đó nên để database lo.

## Khi cần dữ liệu đúng thì dùng database

Postgres có sẵn lock gắn với transaction: không thể hết hạn khi transaction còn chạy, và connection chết thì lock tự nhả cùng với những thay đổi chưa commit.

Lấy ví dụ trừ tồn kho. Cách nhiều người nghĩ đến là lấy Redis lock, `SELECT stock`, kiểm tra, rồi `UPDATE`. Chỉ cần một lần pause giữa `SELECT` và `UPDATE` là hai request cùng thấy còn 1 sản phẩm. Trong khi database làm được việc này trong một câu lệnh:

```sql
-- Check and decrement under the row lock, never below zero
UPDATE products SET stock = stock - $2
WHERE id = $1 AND stock >= $2;
-- rowCount = 0 means out of stock
```

Khi luật phức tạp hơn một điều kiện `WHERE`:

- **`SELECT ... FOR UPDATE`**: lock các row cần đọc, kiểm tra luật trong code rồi mới ghi, tất cả trong một transaction.
- **`pg_advisory_xact_lock(key)`**: khi chưa có row nào để lock, ví dụ giới hạn một voucher chỉ dùng được 100 lần. Lock tự nhả lúc commit hoặc rollback.
- **`UNIQUE` hoặc exclusion constraint**: chặn trùng ở tầng dữ liệu, ví dụ hai booking chồng giờ nhau.

Cách kết hợp mấy thứ này với order và booking mình có viết trong bài [idempotency](/vi/posts/idempotency-payments-orders-bookings).

## Mình sẽ chọn thế nào

- **Cache dữ liệu đọc nhiều:** cache-aside, xoá key sau khi commit, TTL có jitter, cache cả `null` với TTL ngắn.
- **Key nóng, load nặng:** singleflight trước, thêm stale-while-revalidate nếu chấp nhận được dữ liệu cũ vài chục giây. Redis lock để dành cho những lần load thật sự đắt.
- **Cron job chỉ nên chạy trên một replica:** `SET NX PX` cộng release bằng Lua là đủ, hoặc `pg_try_advisory_lock` nếu không muốn phải canh TTL. Job vẫn nên chạy hai lần mà không sao.
- **Tồn kho, thanh toán, booking:** để database lo bằng `UPDATE` có điều kiện, constraint, `FOR UPDATE`. Không dựa vào Redis lock.

Redis lock rất tiện để tránh làm một việc nhiều lần. Còn chuyện dữ liệu có đúng hay không thì mình để chính nơi lưu dữ liệu tự bảo vệ.
