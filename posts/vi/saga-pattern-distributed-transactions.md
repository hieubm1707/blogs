---
title: 'Saga pattern: transaction xuyên nhiều service'
date: 2026-11-25
---
Khi orders, tồn kho và payments nằm chung một database, đặt hàng chỉ là một transaction: lỗi ở đâu thì rollback hết. Tách chúng thành nhiều service, mỗi service một database, cộng thêm một payment provider bên ngoài, thì cái `BEGIN ... COMMIT` đó không dùng được nữa. Bài này mình ghi lại cách mình hiểu về saga pattern, cách hay dùng nhất cho bài toán này, và mấy chỗ khó của nó.

---

## Vì sao một transaction không đủ

Mỗi database tự commit phần của nó, nhưng không có gì đảm bảo cả ba cùng commit. Payment provider thì càng không: gọi Stripe hay một cổng thanh toán là một HTTP call sang hệ thống khác, không có transaction nào để tham gia. Tồn kho đã giữ mà trừ tiền thất bại thì phải có thứ gì đó trả tồn kho lại, và thứ đó là code của mình.

Cách kinh điển để nhiều database commit cùng nhau là two-phase commit (2PC, hay XA). Coordinator yêu cầu mọi participant prepare (ghi xuống đĩa, giữ lock, hứa là commit được), tất cả trả lời yes thì mới gửi commit. Nghe hợp lý, nhưng giữa các service thì rất ít khi dùng:

- Coordinator chết sau khi các participant đã prepare thì các transaction đó bị treo, lock giữ nguyên cho đến khi coordinator lên lại.
- Cả luồng chỉ chạy được khi tất cả cùng sống. Ba service, mỗi cái 99.9%, thì cả luồng còn khoảng 99.7%.
- Lock bị giữ qua nhiều vòng network, mấy row nóng như tồn kho của sản phẩm bán chạy sẽ bị nghẽn.
- Phần lớn những thứ mình gọi tới không hỗ trợ. Stripe, API gửi email, Redis hay Kafka consumer đều không có pha "prepare".

Nên thay vì cố commit atomic xuyên service, mình chấp nhận eventual consistency, miễn là có đường lui rõ ràng khi một bước bị lỗi.

## Saga là gì

Saga là một chuỗi transaction cục bộ T1, T2, ..., Tn. Mỗi bước commit trong service của nó rồi kích hoạt bước tiếp theo. Nếu Tk lỗi, saga chạy các compensation Ck-1, ..., C1 theo thứ tự ngược lại.

Compensation không phải rollback. Bước gốc đã commit, request khác có thể đã thấy kết quả của nó, nên compensation là một hành động nghiệp vụ để hoàn tác:

| Bước                 | Compensation               | Người dùng thấy gì             |
| -------------------- | -------------------------- | ------------------------------ |
| Tạo order            | Chuyển order sang `cancelled` | Một đơn đã huỷ              |
| Giữ tồn kho          | Trả lại tồn kho            | Gần như không thấy gì          |
| Authorize thanh toán | Void authorization         | Một khoản tạm giữ rồi biến mất |
| Capture thanh toán   | Refund                     | Bị trừ tiền rồi được hoàn      |
| Gửi mail xác nhận    | Gửi mail xin lỗi           | Nhận cả hai email              |

Dòng cuối cho thấy có những thứ không hoàn tác được, chỉ có thể làm thêm một việc khác để bù. Vì vậy thứ tự các bước rất quan trọng, mình nói thêm ở phần dưới.

## Ví dụ: luồng đặt hàng

Các bước: tạo order (status `pending_payment`), giữ tồn kho, authorize thanh toán, capture, tạo vận đơn. Khi thẻ bị từ chối ở bước authorize thì saga chạy như sau:

```text
T1 tạo order        ok    status pending_payment
T2 giữ tồn kho      ok
T3 authorize        FAIL  thẻ bị từ chối
C2 trả tồn kho      ok    compensation chạy ngược lại
C1 huỷ order        ok    status cancelled
```

Capture là bước quyết định, hay được gọi là pivot. Trước pivot, lỗi ở đâu cũng compensate được. Sau pivot thì không quay lại nữa: tạo vận đơn nằm sau capture, nên nếu API bên vận chuyển lỗi thì cách xử lý là retry và báo người trực, chứ không phải refund cho khách.

## Choreography và orchestration

Có hai cách điều phối một saga.

**Choreography:** không có ai đứng giữa. Mỗi service nghe event, làm phần của mình rồi publish event tiếp theo. Order service publish `order.placed`, inventory giữ hàng rồi publish `stock.reserved`, payments trừ tiền, nếu lỗi thì publish `payment.failed` để inventory trả hàng, và cứ thế. Mỗi mũi tên là outbox cộng consumer idempotent như trong bài [Kafka retry patterns](/vi/posts/kafka-retry-patterns), nên không cần thêm hạ tầng gì. Cái giá là luồng bị rải ra nhiều service. Muốn biết order 42 đang kẹt ở đâu thì phải đọc log của bốn service, và các service bắt đầu phụ thuộc vào event của nhau.

**Orchestration:** một thành phần (thường nằm luôn trong order service) giữ trạng thái của từng saga trong database, gửi command tới từng service rồi xử lý reply. Cả luồng nằm ở một chỗ, nên định nghĩa saga chỉ còn là một danh sách bước:

```ts
type SagaStep<P> = {
  name: string
  execute: (p: P) => Command
  compensate?: (p: P) => Command // none for the pivot and the steps after it
  timeoutMs: number
}

const placeOrderSteps: SagaStep<PlaceOrder>[] = [
  { name: 'reserve_stock', execute: reserveStock, compensate: releaseStock, timeoutMs: 30_000 },
  { name: 'authorize_payment', execute: authorize, compensate: voidAuth, timeoutMs: 60_000 },
  { name: 'capture_payment', execute: capture, timeoutMs: 60_000 }, // pivot
  { name: 'create_shipment', execute: createShipment, timeoutMs: 120_000 } // retry only
]
```

Chỗ quan trọng nhất của orchestrator là cập nhật trạng thái saga và ghi command tiếp theo vào outbox trong cùng một transaction. Như vậy restart hay deploy không làm mất dấu saga nào, và không có command nào được gửi cho một trạng thái chưa lưu. Thêm một job quét các saga quá `deadline` để xử lý timeout, vì reply có thể không bao giờ tới.

|                    | Choreography                        | Orchestration                         |
| ------------------ | ----------------------------------- | ------------------------------------- |
| Luồng nằm ở đâu    | Rải trong các event handler         | Một định nghĩa và một bảng            |
| Phụ thuộc          | Service biết event của nhau         | Service chỉ biết command của mình     |
| Xem saga đang ở đâu | Cần distributed tracing            | Query bảng `sagas`                    |
| Timeout            | Không ai chịu trách nhiệm           | Job quét deadline                     |
| Thêm một bước      | Sửa nhiều service                   | Thêm một phần tử vào danh sách bước   |
| Hợp với            | 2-3 bước, luồng đơn giản            | Luồng dài, có tiền, nhiều nhánh lỗi   |

Mình thường dùng choreography cho những phản ứng kiểu fan-out không cần hoàn tác (cộng điểm, gửi mail, analytics), và chuyển sang orchestration ngay khi có compensation dính tới tiền.

## Compensation phải thành công

Bước thường bị lỗi thì còn compensate. Compensation bị lỗi thì hết đường lui, nên compensation cần chặt hơn:

- **Idempotent.** Nó sẽ bị giao lại, bị gửi lại sau timeout. Hoàn tác một thứ đã hoàn tác rồi thì coi như thành công.
- **Chạy được cả khi bước gốc chưa từng xảy ra.** Sau timeout, saga không biết bước đó đã chạy hay chưa. Trả tồn kho chưa từng giữ cũng phải trả về thành công.
- **Retry cho tới khi xong.** Compensation không nên có lỗi nghiệp vụ, lỗi tạm thời thì cứ retry.
- **Có đường cho người xử lý.** Refund bị từ chối vì thẻ đã đóng thì code không tự giải quyết được. Mình sẽ đưa saga vào một trạng thái kiểu `needs_attention`, đặt alert, và làm một màn hình admin để gửi lại command hoặc đánh dấu đã xử lý tay.

## Saga không có isolation

Saga có A, C, D trong ACID nhưng không có I. Mỗi bước commit ngay nên request khác thấy được trạng thái dở dang: khách khác thấy "chỉ còn 1" vì một lượt giữ hàng sắp bị trả lại, báo cáo tính cả đơn sắp bị huỷ. Vài cách đối phó:

- **Semantic lock.** Status `pending_payment` chính là một lock ở mức ứng dụng. Khi order còn ở status này, API huỷ đơn trả `409`, báo cáo bỏ qua nó, UI hiện "đang xử lý". Chỉ saga mới được đổi status.
- **Cập nhật kiểu cộng trừ, không ghi đè.** Compensation khôi phục một giá trị đã lưu sẽ xoá mất thay đổi xảy ra ở giữa:

```ts
// restores a snapshot: wipes out a restock that happened in between
await db.query('UPDATE products SET stock = $2 WHERE id = $1', [id, stockBefore])

// commutative: correct no matter what happened in between
await db.query('UPDATE products SET stock = stock + $2 WHERE id = $1', [id, qty])
```

- **Kiểm tra lại trước pivot.** Payment service chỉ capture khi authorization còn hiệu lực và số tiền khớp, không tin vào dữ liệu saga đọc từ mấy bước trước.

## Thứ tự các bước

Thứ tự quyết định có bao nhiêu thứ phải hoàn tác khi lỗi:

- Bước rẻ và hoàn tác được thì làm trước. Kiểm tra tồn kho trước khi đụng tới tiền, phần lớn lỗi khi đó chỉ cần trả hàng.
- Tách authorize và capture. Authorization chỉ tạm giữ tiền, void thì khách không thấy lần trừ nào. Với Stripe là PaymentIntent có `capture_method: 'manual'`. Authorization thường hết hạn sau khoảng 7 ngày, đó cũng là giới hạn thời gian saga được chạy trước pivot.
- Bước không hoàn tác được (capture) đặt muộn, sau mọi bước có thể lỗi vì lý do nghiệp vụ.
- Những gì khách nhìn thấy, như mail "đặt hàng thành công", gửi sau khi saga hoàn tất, không gửi lúc vừa tạo order.

## Temporal và các workflow engine

Tự viết orchestrator trên Postgres và Kafka không quá khó với một hai saga, nhưng timer, retry, màn hình theo dõi đều phải tự làm. Các workflow engine có sẵn những thứ đó:

- **Temporal:** viết saga như code TypeScript bình thường, sau mỗi activity thì push compensation tương ứng vào một danh sách, gặp lỗi thì chạy ngược danh sách đó trong `catch`. Engine lưu từng bước và replay lại sau khi crash.
- **AWS Step Functions:** state machine khai báo với `Retry` và `Catch`, managed hoàn toàn nhưng gắn chặt với AWS.
- **Camunda:** mô hình BPMN, hợp với quy trình có bước do người duyệt.

Theo mình, đáng dùng khi có nhiều loại saga, luồng kéo dài nhiều ngày, hoặc nhiều timer. Chỉ một hai saga thì một state machine tự viết trên hạ tầng sẵn có là đủ, và nếu các bước đã tách `execute`/`compensate` rõ ràng thì sau này chuyển sang engine cũng không tốn nhiều công.

## Khi nào không cần saga

Mình chỉ dùng saga khi dữ liệu thật sự đã nằm ở nhiều service. Nếu orders, tồn kho và payments vẫn chung một database (kiểu modular monolith), cứ dùng transaction: có isolation và đơn giản hơn mọi thứ trong bài này rất nhiều. Lời gọi payment provider vẫn nằm ngoài transaction, nhưng đó là chuyện [idempotency](/vi/posts/idempotency-payments-orders-bookings), chưa cần tới saga.

Nếu không bước nào cần hoàn tác, ví dụ "đơn đã thanh toán thì cộng điểm và gửi hoá đơn", thì chỉ cần event và consumer idempotent. Còn nếu hai service lúc nào cũng phải thay đổi cùng nhau, có lẽ chúng nên là một service.

## Mình sẽ chọn thế nào

- **Một database:** transaction, không saga.
- **Vài service, luồng ngắn, không dính tiền:** choreography với outbox và consumer idempotent.
- **Luồng có thanh toán hoặc nhiều nhánh lỗi:** orchestration, trạng thái lưu trong database của mình.
- **Nhiều saga, luồng chạy dài, nhiều timer:** cân nhắc Temporal hoặc một workflow engine.

Dù chọn cách nào, phần tốn công nhất vẫn là compensation: làm cho nó idempotent, retry được, và có người xử lý khi nó không tự xong.
