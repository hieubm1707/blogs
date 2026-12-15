---
title: 'Idempotency cho thanh toán, đặt hàng và đặt phòng'
date: 2025-02-19
---
Khách bấm thanh toán, app timeout sau 10 giây trong khi server thật ra đã trừ tiền xong, app gửi lại request và khách bị trừ tiền lần hai. Retry thì không tránh được, nên phía server phải làm sao để một request gửi hai lần cũng chỉ có tác dụng một lần. Bài này mình ghi lại cách mình xử lý idempotency và áp dụng cho ba trường hợp hay gặp: thanh toán, đặt hàng, đặt phòng.

---

## Request trùng từ đâu ra

Một thao tác là idempotent khi gọi một lần hay nhiều lần thì trạng thái trên server vẫn như nhau. Theo chuẩn HTTP thì `GET`, `PUT`, `DELETE` là idempotent, còn `POST` thì không. Mà thanh toán, đặt hàng, đặt phòng đều là `POST`.

Vấn đề nằm ở chỗ client không phân biệt được hai trường hợp: request chưa tới được server, và request đã chạy xong nhưng response bị mất trên đường về. Cả hai đều chỉ hiện ra là timeout, nên client chỉ còn cách gửi lại. Ngoài timeout, request trùng còn đến từ:

- Người dùng bấm nút hai lần.
- Mạng di động chập chờn, thư viện HTTP tự gửi lại, có khi vài phút sau.
- Load balancer hoặc proxy tự retry khi kết nối tới upstream bị reset.
- Kafka consumer chạy at-least-once, cùng một message có thể được giao lại.

## Idempotency-Key

Cách phổ biến nhất, Stripe hay Adyen đều làm vậy: client sinh một UUID cho mỗi hành động của người dùng (ví dụ lúc mở màn hình checkout) và gửi trong header `Idempotency-Key`. Mọi lần retry của hành động đó dùng lại đúng key này. Key phải do client tạo, vì nếu server tự sinh key cho mỗi request thì mỗi lần retry lại có một key mới và chẳng chặn được gì.

Server lưu key vào một bảng, gắn theo `user_id`, kèm hash của request (method, path, body) và trạng thái. Bước giành key phải là một câu lệnh atomic:

```sql
-- Only one of several concurrent requests gets a row back
INSERT INTO idempotency_keys (user_id, key, request_hash, status)
VALUES ($1, $2, $3, 'in_progress')
ON CONFLICT (user_id, key) DO NOTHING
RETURNING key;
```

Hai request cùng key đến cùng lúc thì chỉ một request nhận được row. Request còn lại đọc row đã có ra và rơi vào một trong các trường hợp sau:

| Trường hợp                   | Server làm gì                                          |
| ---------------------------- | ------------------------------------------------------ |
| Key mới                      | Giành key (`in_progress`), chạy handler, lưu response  |
| Cùng key, đang `in_progress` | Trả `409` kèm `Retry-After`, client thử lại sau        |
| Cùng key, đã `completed`     | Trả lại đúng status và body đã lưu, không chạy handler |
| Cùng key, khác payload       | Trả `422`, client đã dùng nhầm key                     |

Có hai chi tiết dễ sai. Thứ nhất, chỉ lưu response khi đã commit một thay đổi: thẻ bị từ chối là một kết quả thật nên lưu lại được, còn lỗi `500` thì nên xoá key để lần retry được chạy lại thật sự. Lưu cả `500` thì retry bao nhiêu lần cũng nhận lại đúng lỗi đó. Thứ hai, process có thể chết giữa chừng và để key kẹt ở `in_progress`, nên cần một lock timeout để lần retry sau được giành lại key.

## Lưu kết quả trong cùng transaction

Đây là chỗ mình thấy hay sai nhất. Nếu handler commit đơn hàng xong rồi mới cập nhật bảng key ở một bước riêng, chỉ cần process chết ở giữa hai bước là retry sẽ tạo ra đơn thứ hai:

```text
Ghi riêng:
  BEGIN; INSERT order; COMMIT          order đã có
  -- process crash --
  UPDATE idempotency_keys ...          không bao giờ chạy
  retry: key chưa completed            order thứ hai

Một transaction:
  BEGIN; INSERT order; UPDATE idempotency_keys ...; COMMIT
```

Vì vậy middleware chỉ làm việc giành key. Việc đánh dấu `completed` và lưu response thì handler làm ngay trong transaction ghi nghiệp vụ. Crash trước `COMMIT` thì cả hai cùng rollback, retry chạy lại từ đầu. Crash sau `COMMIT` thì retry nhận lại response đã lưu.

Cũng vì lý do này mà mình lưu key trong PostgreSQL chứ không dùng Redis. `SET NX PX` trên Redis nhanh và tự hết hạn, nhưng nó không nằm chung transaction với database, nên lại quay về đúng lỗ hổng ở trên. Với endpoint rất nóng có thể đặt thêm Redis phía trước để chặn sớm request trùng, còn tính đúng thì vẫn dựa vào bảng trong database.

## Thanh toán

Thanh toán có thêm một bên thứ ba là payment provider. Nguyên tắc ở đây: không bao giờ gọi provider hai lần mà không dùng cùng một idempotency key bên phía provider. Thứ tự mình hay làm:

1. Insert một payment trạng thái `pending` rồi commit. Từ đây payment đã có id cố định.
2. Gọi provider với key suy ra từ id đó, ví dụ `payment-<id>`. Lời gọi này nằm ngoài transaction, vì giữ transaction mở trong lúc chờ một HTTP call vài giây là chiếm connection và lock vô ích.
3. Có kết quả thì cập nhật payment, order và lưu response trong cùng một transaction.

Trường hợp khó là bước 2 bị timeout: không ai biết khách đã bị trừ tiền hay chưa. Lúc này cứ để payment ở `pending` và trả `5xx` cho client. Lần retry sẽ tìm thấy đúng payment đó và gọi provider với cùng key. Nếu lần trước đã charge thành công, provider trả lại kết quả cũ chứ không trừ tiền thêm (Stripe giữ key 24 giờ). Nói cách khác, key ở API của mình chống tạo trùng payment trong database, còn key gửi cho provider mới là thứ chống trừ tiền khách hai lần.

Webhook cũng là at-least-once: một event có thể tới hai lần, tới muộn, hoặc tới trước khi API kịp xử lý xong. Mình loại trùng bằng event id của provider, và chỉ cho payment rời trạng thái `pending` đúng một lần:

```sql
-- Same transaction: record the event first, skip if it was already seen
INSERT INTO provider_events (event_id) VALUES ($1)
ON CONFLICT DO NOTHING;

-- Only a pending payment can move: a late "failed" never overwrites "succeeded"
UPDATE payments SET status = $3, updated_at = now()
WHERE id = $2 AND status = 'pending';
```

Nếu `INSERT` không chèn được row nào thì event đã xử lý rồi, bỏ qua. API, webhook và job đối soát đều nên đi qua cùng một câu `UPDATE ... WHERE status = 'pending'` này, kết quả nào tới trước thì được ghi, tới sau thì không đổi gì.

Còn nếu client bỏ cuộc và webhook cũng không tới thì payment nằm mãi ở `pending`. Cần một job chạy định kỳ, lấy các payment `pending` quá lâu và hỏi lại provider, tìm theo payment id đã gửi trong metadata. Job này chỉ được hỏi, tuyệt đối không tạo charge mới.

## Đặt hàng

Với đơn hàng, mình thích để chính domain mang key: client gửi thêm `clientOrderId` (có thể dùng luôn UUID của header), và bảng `orders` có `UNIQUE (user_id, client_order_id)`. Như vậy kể cả khi row trong bảng key đã hết hạn và bị dọn, database vẫn không cho tạo đơn thứ hai.

```sql
-- 1. The unique constraint decides, not a SELECT before the INSERT
INSERT INTO orders (user_id, client_order_id, product_id, quantity, total)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (user_id, client_order_id) DO NOTHING
RETURNING id;

-- 2. Only if a row came back: decrement stock, never below zero
UPDATE products SET stock = stock - $4
WHERE id = $3 AND stock >= $4;
```

Thứ tự ở đây quan trọng: insert đơn trước, trừ kho sau. Nếu trừ kho trước, lần retry của một đơn vừa mua món hàng cuối cùng sẽ thấy `stock = 0` và báo hết hàng, dù đơn đã tồn tại. Khi `INSERT` không trả row nào thì đọc đơn cũ ra trả về, không đụng vào kho. Khi `UPDATE` không trả row nào thì là hết hàng, throw để rollback luôn đơn vừa tạo.

Cái bẫy hay gặp là `SELECT` kiểm tra đơn đã có chưa rồi mới `INSERT`. Hai request đồng thời đều thấy "chưa có" và cùng insert. Chỉ unique constraint mới chặn được race này. Kho cũng vậy: `UPDATE ... WHERE stock >= $4` lock row sản phẩm, nên hai đơn tranh nhau món cuối không thể cùng thành công, khác với kiểu đọc stock lên rồi mới ghi xuống.

## Đặt phòng

Đặt phòng khó hơn vì điều kiện là hai booking của cùng một phòng không được chồng thời gian lên nhau. Unique constraint không diễn đạt được chuyện này, nhưng exclusion constraint của PostgreSQL thì được:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- No two active bookings of the same room may overlap
ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap
  EXCLUDE USING gist (room_id WITH =, stay WITH &&)
  WHERE (status IN ('held', 'confirmed'));

-- Confirm: only a live hold can move, so a retry changes nothing
UPDATE bookings SET status = 'confirmed', held_until = NULL
WHERE id = $1 AND status = 'held' AND held_until > now();
```

Cột `stay` có kiểu `tstzrange`, mặc định là khoảng nửa mở `[check-in, check-out)`, nên khách sau check-in đúng giờ khách trước check-out thì không bị tính là trùng. Hai người cùng đặt một phòng trong cùng một giây thì database từ chối một người với lỗi `23P01`, API bắt lỗi này và trả `409`.

Luồng đặt phòng thường có bước giữ phòng (hold) khoảng 10 phút trong lúc khách thanh toán. Phần `WHERE` của constraint không dùng được `now()`, nên một hold đã hết hạn vẫn chiếm chỗ cho đến khi có ai chuyển nó sang `expired`. Mình xử lý bằng cách, trong cùng transaction và trước khi insert hold mới, chuyển các hold quá hạn giao với khoảng ngày đó sang `expired`, thêm một job quét định kỳ cho phần còn lại.

Bước xác nhận là câu `UPDATE` cuối ở trên, một lần chuyển trạng thái có điều kiện nên tự nó đã idempotent. Không có row nào được cập nhật thì đọc lại booking: đã `confirmed` nghĩa là đây là retry, trả `200` như lần trước; hold đã hết hạn thì trả `410` để khách giữ phòng lại.

## Mình sẽ làm thế nào

- Endpoint `POST` nào có tiền hoặc tồn kho phía sau thì nhận `Idempotency-Key`. Key do client tạo một lần cho mỗi hành động, gắn theo user (không thì user này có thể nhận nhầm response của user khác), giữ ít nhất 24 giờ.
- Lưu key trong cùng database với dữ liệu nghiệp vụ và đánh dấu xong trong cùng transaction. Redis chỉ để chặn sớm nếu thật sự cần.
- Không lưu response `5xx`.
- Luôn có thêm một lớp constraint ở domain: `UNIQUE`, `EXCLUDE`, `UPDATE` có điều kiện. Key có thể hết hạn, middleware có thể có bug, còn constraint thì luôn ở đó.
- Với thanh toán, kết quả không rõ thì hỏi lại provider, đừng charge lại.

Kafka consumer cũng nhận message trùng và xử lý theo cùng ý tưởng: lưu message id vào một bảng trong cùng transaction với thay đổi. Phần retry phía consumer thì có thể xem thêm bài [Kafka retry patterns](/vi/posts/kafka-retry-patterns).
