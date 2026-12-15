---
title: 'Kafka: khi nào nên dùng và retry message lỗi thế nào'
date: 2025-11-12
---
Kafka chạy rất êm khi mọi thứ đúng. Cái khó nằm ở lúc có lỗi: một service bên ngoài bị timeout, một message hỏng làm kẹt cả partition, hay cùng một event bị xử lý hai lần. Bài này mình ghi lại khi nào thì nên dùng Kafka, và vài ý chính khi thiết kế retry cho consumer.

---

## Kafka hợp với việc gì

Kafka về bản chất là một log. Message ghi vào topic, chia theo partition, đọc xong vẫn còn đó cho đến khi hết retention. Nhiều consumer group đọc cùng một topic độc lập với nhau, mỗi group giữ offset riêng. Message cùng key luôn vào cùng partition nên giữ được thứ tự theo key. Từ mấy đặc điểm đó, Kafka hợp với các trường hợp như:

- **Một event, nhiều bên cần biết.** Đơn hàng vừa đặt thì inventory trừ kho, service email gửi xác nhận, analytics ghi nhận, hệ thống điểm thưởng cộng điểm. Mỗi bên là một consumer group riêng. Sau này cần thêm bước kiểm tra gian lận thì chỉ thêm một group, không phải sửa order service.
- **Event thanh toán.** `payment.succeeded`, `payment.failed`, `payment.refunded` dùng `orderId` làm key nên các event của cùng một đơn luôn đúng thứ tự. Topic cũng đóng vai trò lịch sử: service mới có thể đọc lại từ đầu để dựng dữ liệu riêng, job đối soát có thể so với báo cáo của cổng thanh toán.
- **Activity tracking, audit log.** Lượt xem, tìm kiếm, thêm vào giỏ, thao tác của admin. Lưu lượng lớn, chỉ ghi thêm, nhiều nơi cùng đọc (ClickHouse, S3, model chống gian lận).
- **CDC.** Debezium đọc thay đổi của PostgreSQL đẩy vào Kafka, consumer cập nhật search index, xoá cache Redis hay đổ vào data warehouse mà không cần sửa code ghi dữ liệu.

## Khi nào không nên dùng

- **Job queue đơn giản.** Gửi email chào mừng hay resize ảnh thì không cần cả một cluster. BullMQ trên Redis có sẵn attempts, backoff, delayed job. Một bảng `jobs` trong PostgreSQL kèm `FOR UPDATE SKIP LOCKED` cũng dùng được khá lâu.
- **Request/response.** Bên gọi cần câu trả lời ngay thì dùng HTTP hoặc gRPC.
- **Lưu lượng thấp.** Vài trăm event một ngày không đáng để vận hành broker, partition và theo dõi lag.
- **Cần delay, priority hay lập lịch cho từng message.** Kafka không có sẵn, phần retry topic bên dưới thực chất là cách lách. BullMQ và RabbitMQ có sẵn mấy thứ này.
- **Không có người vận hành.** Kafka cần theo dõi lag, ổ đĩa, replica. Bản managed (Confluent Cloud, MSK) đỡ việc nhưng không rẻ.

So sánh nhanh với hai lựa chọn hay gặp:

|                | Kafka                         | RabbitMQ                        | BullMQ (Redis)                 |
| -------------- | ----------------------------- | ------------------------------- | ------------------------------ |
| Mô hình        | Log, đọc xong message vẫn còn | Broker, ack xong message bị xoá | Job queue lưu trong Redis      |
| Replay         | Có, reset offset              | Không (trừ RabbitMQ Streams)    | Không                          |
| Fan-out        | Nhiều consumer group          | Exchange copy sang nhiều queue  | Không tự nhiên                 |
| Retry và delay | Tự dựng (retry topic, DLQ)    | Dead letter exchange, TTL       | Có sẵn                         |
| Vận hành       | Nặng, hoặc managed tốn phí    | Trung bình                      | Nhẹ nếu đã có Redis            |
| Hợp với        | Event streaming, CDC, audit   | Định tuyến task                 | Background job trong app Node  |

## Lỗi nào thì nên retry

Consumer lỗi vì hai kiểu lý do khác hẳn nhau, nên trước khi retry cần phân biệt được:

| Retryable (thử lại có thể được)     | Non-retryable (thử bao nhiêu cũng lỗi) |
| ----------------------------------- | -------------------------------------- |
| Timeout, connection reset           | JSON sai, schema không khớp            |
| HTTP 429, 502, 503 từ bên thứ ba    | Thiếu field bắt buộc, id không tồn tại |
| Deadlock, DB đang failover          | HTTP 400, 422 từ bên thứ ba            |

Kết quả nghiệp vụ như "hết hàng" hay "thẻ bị từ chối" thì không phải lỗi. Đó là kết quả bình thường, cứ cập nhật trạng thái đơn rồi phát event, không retry.

Message thuộc nhóm non-retryable gọi là poison message. Không giới hạn số lần thử thì nó bị retry mãi, và tuỳ cách retry, có thể kéo theo cả các message phía sau.

## Retry tại chỗ sẽ chặn partition

Cách đơn giản nhất là retry ngay trong handler với exponential backoff, vài lần rồi bỏ. Cách này giữ được thứ tự và xử lý tốt lỗi thoáng qua như deadlock hay một lần 502. Vấn đề là trong lúc chờ, cả partition đứng yên. Provider email sập 10 phút mà consumer cứ retry tại chỗ 10 phút thì mọi đơn hàng khác trên partition đó cũng phải chờ theo, consumer lag tăng vọt.

Thêm một chuyện nữa: kafkajs gửi heartbeat từ vòng lặp consume. Một message xử lý lâu hơn `sessionTimeout` (mặc định 30 giây) thì consumer bị loại khỏi group, partition chuyển sang consumer khác và message bị xử lý lại. Muốn chờ lâu thì phải gọi `heartbeat()` giữa các lần thử.

Mình thường chỉ retry tại chỗ tổng cộng vài giây. Lâu hơn thì đưa message ra khỏi partition.

## Retry topic và DLQ

Kafka không có delay cho từng message, nên cách phổ biến là dựng một chuỗi retry topic, mỗi topic một mức delay cố định, cuối cùng là dead letter topic (DLQ):

```text
orders ──► orders.retry.5s ──► orders.retry.1m ──► orders.retry.10m ──► orders.dlq
```

Khi xử lý lỗi, consumer copy message sang topic kế tiếp, ghi số lần thử, topic gốc, nội dung lỗi và thời điểm được xử lý lại vào header. Lỗi non-retryable thì bỏ qua các bậc, vào thẳng DLQ:

```ts
const RETRY_STEPS = [
  { topic: 'orders.retry.5s', delayMs: 5_000 },
  { topic: 'orders.retry.1m', delayMs: 60_000 },
  { topic: 'orders.retry.10m', delayMs: 600_000 }
]

async function routeFailure({ topic, message }: EachMessagePayload, err: unknown) {
  const attempt = Number(header(message, 'x-attempt') ?? '0') + 1
  const step =
    err instanceof NonRetryableError ? undefined : RETRY_STEPS[attempt - 1]

  await producer.send({
    topic: step?.topic ?? 'orders.dlq',
    messages: [{
      key: message.key, // same key: per-key order holds inside the retry topic
      value: message.value,
      headers: {
        ...message.headers,
        'x-attempt': String(attempt),
        'x-original-topic': header(message, 'x-original-topic') ?? topic,
        'x-error': String(err).slice(0, 500),
        ...(step && { 'x-retry-at': String(Date.now() + step.delayMs) })
      }
    }]
  })
}
```

Consumer chính tắt auto-commit và chỉ commit khi message đã xử lý xong hoặc đã chuyển đi được:

```ts
await consumer.run({
  autoCommit: false,
  eachMessage: async (p) => {
    try {
      await handleOrder(p.message) // in-place retry inside, a few seconds max
    } catch (err) {
      // If this throws too, nothing is committed and the message is read again
      await routeFailure(p, err)
    }
    // The committed offset is the NEXT offset to read
    const offset = (BigInt(p.message.offset) + 1n).toString()
    await consumer.commitOffsets([
      { topic: p.topic, partition: p.partition, offset }
    ])
  }
})
```

Consumer cho các retry topic làm tương tự, thêm một bước: nếu `x-retry-at` chưa đến thì pause partition đó (trong kafkajs, `p.pause()` trả về hàm resume, gọi lại bằng `setTimeout`) rồi throw để message được giao lại sau. Message trong cùng một retry topic có cùng delay, nên message đầu chưa đến hạn thì các message sau cũng chưa, pause cả partition là được.

Hai điều nên làm ngay từ đầu:

- **Mỗi consumer group một chuỗi retry riêng**, ví dụ `inventory.orders.retry.1m` và `email.orders.retry.1m`. Dùng chung thì một message chỉ lỗi ở email cũng bị inventory xử lý lại.
- **DLQ để retention dài và có alert.** DLQ không ai xem thì cũng như mất dữ liệu, chỉ là mất chậm hơn. Sửa xong nguyên nhân thì redrive message từ DLQ về topic gốc, giữ nguyên message id.

## Retry non-blocking làm mất thứ tự

Retry topic giúp partition không bị kẹt, đổi lại là thứ tự của key bị lỗi không còn nữa:

```text
key = order 42:  [order.placed]  [order.cancelled]

t0  order.placed     fails (DB timeout) ──► orders.retry.5s
t1  order.cancelled  succeeds: releases stock that was never reserved
t6  order.placed     retried, succeeds: reserves stock for a cancelled order
```

Có ba hướng xử lý:

- **Viết handler không phụ thuộc thứ tự.** Kiểm tra trạng thái hiện tại thay vì tin vào thứ tự event, ví dụ chỉ trừ kho khi đơn còn ở trạng thái `placed`. Lần retry muộn ở `t6` khi đó sẽ không làm gì. Mình thấy đây là hướng nên nghĩ tới đầu tiên.
- **Park key.** Khi một key đang nằm trong chuỗi retry, các message sau của key đó cũng đẩy thẳng vào retry topic cho tới khi message trước thành công. Chạy được, nhưng thêm khá nhiều code phải bảo trì.
- **Giữ retry blocking** cho những luồng bắt buộc đúng thứ tự và ít khi lỗi, có giới hạn số lần thử và DLQ ở cuối, chấp nhận lag khi có sự cố.

## Consumer phải idempotent

Kafka có exactly-once, nhưng chỉ cho pipeline đọc từ topic này rồi ghi sang topic khác. Khi consumer ghi vào PostgreSQL, gọi cổng thanh toán hay gửi email thì đảm bảo đó không còn áp dụng. Thực tế consumer phía backend gần như đều chạy at-least-once: xử lý xong mới commit. Crash giữa hai bước đó, rebalance, producer retry, redrive DLQ đều có thể khiến một message được xử lý hơn một lần.

Vì vậy handler phải chịu được message trùng. Cách đơn giản là producer gắn một id cố định vào header `x-message-id`, consumer insert id đó vào bảng `processed_messages` có unique key `(consumer_group, message_id)` trong cùng transaction với thay đổi nghiệp vụ. Insert không được dòng nào nghĩa là message đã xử lý rồi, rollback và bỏ qua. Cách chọn key và lưu kết quả mình viết kỹ hơn ở [bài về idempotency](/vi/posts/idempotency-payments-orders-bookings).

Chiều ngược lại cũng cần để ý: đừng commit trước khi xử lý xong. Quên `await` trong `eachMessage`, hay đẩy message vào một queue trong bộ nhớ để xử lý sau, đều cho cùng một kết quả: offset đã commit, process crash là mất message.

## Outbox để không mất event

Phía producer có một lỗi rất hay gặp là ghi DB xong rồi mới gửi lên Kafka. Hai thao tác này không atomic với nhau, process chết ở giữa là đơn hàng có mà event thì không. Outbox giải quyết bằng cách ghi event vào một bảng trong cùng transaction với đơn hàng:

```ts
// Wrong: a crash between these two lines loses the event
await db.query('INSERT INTO orders ...')
await producer.send({ topic: 'orders', messages })

// Outbox: the event exists if and only if the order exists
await db.query('BEGIN')
const { rows } = await db.query('INSERT INTO orders ... RETURNING id')
await db.query(
  `INSERT INTO outbox (topic, key, payload) VALUES ('orders', $1, $2)`,
  [rows[0].id, JSON.stringify(event)]
)
await db.query('COMMIT')
```

Một relay riêng đọc các dòng `published_at IS NULL` theo thứ tự, gửi lên Kafka với id của dòng làm `x-message-id`, rồi đánh dấu đã publish. Relay crash sau khi gửi mà chưa kịp đánh dấu thì batch đó bị gửi lại, thêm một lý do để consumer phải idempotent. Nên chạy một instance relay để giữ thứ tự, và dọn các dòng đã publish định kỳ. Lưu lượng lớn hơn thì có thể thay polling bằng Debezium đọc WAL.

Producer thì bật `idempotent: true`, để `acks` là all (mặc định của `send()` trong kafkajs) và đặt `min.insync.replicas=2` cho topic. Lưu ý idempotent producer chỉ chống trùng do chính producer retry, không chống việc code gọi `send()` hai lần.

## Mình sẽ chọn thế nào

- **Chỉ cần chạy background job trong một app Node.js:** BullMQ, hoặc bảng `jobs` trong PostgreSQL nếu chưa có Redis. Chưa cần đến Kafka.
- **Cần định tuyến task linh hoạt, lưu lượng vừa phải:** RabbitMQ.
- **Một event nhiều bên đọc, cần replay, CDC hoặc lưu lượng lớn:** Kafka, ưu tiên bản managed nếu team không có người vận hành.

Nếu đã dùng Kafka, mình sẽ làm sẵn mấy thứ này ngay từ đầu: commit thủ công sau khi xử lý, consumer idempotent, phân loại lỗi, retry tại chỗ vài giây rồi chuyển sang retry topic, DLQ có alert, và outbox ở phía producer. Làm từ đầu thì nhẹ, đợi production có sự cố rồi mới thêm thì mệt hơn nhiều.
