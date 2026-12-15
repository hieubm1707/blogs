---
title: 'Database migration không downtime với PostgreSQL'
date: 2025-08-20
---
Deploy app không downtime giờ khá dễ, `pm2 reload` hay rolling update của Kubernetes đều lo được. Database thì khác: chỉ có một schema, và một câu `ALTER TABLE` chạy sai lúc cũng đủ làm API đứng vài phút. Bài này mình ghi lại mấy điều cần nhớ khi viết migration cho PostgreSQL (12 trở lên) để không phải đợi giờ thấp điểm mới dám deploy.

---

## Vì sao migration gây downtime

**Code cũ và code mới dùng chung một schema.** Khi [rolling update](/vi/posts/deploying-node-api-pm2-docker-kubernetes), migration chạy trước, sau đó pod mới thay dần pod cũ. Trong khoảng thời gian đó cả hai version cùng chạy trên schema mới. Nếu migration đổi tên `orders.total` thành `orders.total_amount` ngay trong một bước, các pod cũ còn `SELECT total` sẽ lỗi cho đến khi rollout xong. Rollback app cũng không giúp được, vì bản cũ không đọc được schema mới.

Nên với mỗi migration, mình kiểm tra một điều: nó phải chạy được với cả version đang chạy lẫn version sắp deploy.

**DDL lấy lock, và lock thì xếp hàng.** Phần lớn các lệnh `ALTER TABLE` lấy lock `ACCESS EXCLUSIVE`, chặn cả `SELECT`. Giữ lock này vài mili giây thì không sao. Vấn đề là nếu đang có một query dài trên bảng, câu `ALTER` phải chờ, và trong lúc chờ nó chặn luôn mọi query đến sau:

```text
t0  report:    SELECT ... FROM orders (chạy 3 phút)      giữ ACCESS SHARE
t1  migration: ALTER TABLE orders ADD COLUMN note text   chờ t0
t2  API:       SELECT ... FROM orders WHERE id = 42      chờ sau t1
t3  API:       INSERT INTO orders ...                    chờ sau t1
```

Câu `ALTER` chạy chỉ mất 2 ms, nhưng API đứng suốt 3 phút: pool hết connection, readiness fail, 5xx khắp nơi. Query dài ở `t0` có thể là một job báo cáo, một lần `pg_dump`, hay một transaction bị bỏ quên ở trạng thái `idle in transaction`.

Cách xử lý là không để migration chờ lock lâu:

```sql
SET lock_timeout = '5s';        -- give up instead of queueing in front of traffic
SET statement_timeout = '1min'; -- cap anything slower than expected
ALTER TABLE orders ADD COLUMN note text;
-- ERROR: canceling statement due to lock timeout (SQLSTATE 55P03)
```

Không lấy được lock trong 5 giây thì câu lệnh tự huỷ, query của API chạy tiếp, latency trên bảng đó chỉ tăng tối đa 5 giây. Migration runner nên tự retry sau vài giây khi gặp lỗi `55P03`. `statement_timeout` là lớp bảo vệ thứ hai, phòng khi một câu lệnh hoá ra phải viết lại cả bảng. Phía app, nên đặt thêm `idle_in_transaction_session_timeout` để một transaction bị quên không giữ lock mãi.

## Expand và contract

Với những thay đổi làm hỏng code đang chạy (đổi tên, xoá cột, đổi kiểu), cách an toàn là expand/contract: thêm cái mới bên cạnh cái cũ, chuyển app sang dùng cái mới, rồi mới xoá cái cũ. Mỗi bước là một lần deploy riêng.

Ví dụ đổi `orders.total` thành `orders.total_amount`:

| Deploy       | Migration (chạy trước)           | App ghi                  | App đọc        |
| ------------ | -------------------------------- | ------------------------ | -------------- |
| 1            | `ADD COLUMN total_amount bigint` | `total`                  | `total`        |
| 2            |                                  | `total` + `total_amount` | `total`        |
| Sau deploy 2 | Backfill `total_amount`          |                          |                |
| 3            | `total_amount` NOT NULL          | `total` + `total_amount` | `total_amount` |
| 4            | `total` DROP NOT NULL            | `total_amount`           | `total_amount` |
| 5            | `DROP COLUMN total`              | `total_amount`           | `total_amount` |

Vài chỗ dễ làm sai thứ tự:

- Backfill chỉ chạy khi deploy 2 đã rollout xong hết. Trước đó pod cũ vẫn insert dòng mới mà không có `total_amount`.
- Chuyển phần đọc sang cột mới phải là một deploy riêng. Gộp vào deploy 2 thì pod mới sẽ đọc ra `NULL` với những dòng pod cũ vừa tạo.
- `total` phải bỏ `NOT NULL` trước khi app ngừng ghi nó, nếu không mọi câu insert sẽ lỗi.
- Dual-write chỉ đúng khi mọi chỗ ghi vào `orders` đều ghi cả hai cột. Nếu có script admin hay một service khác ghi thẳng vào bảng, một trigger copy `total` sang `total_amount` sẽ chắc ăn hơn.

Năm lần deploy cho một lần đổi tên nghe thì nhiều, nhưng lần nào cũng rollback được và không cần maintenance window. Còn nếu tên cũ chỉ hơi xấu mà không gây hiểu nhầm, mình thấy để nguyên cũng là một lựa chọn hợp lý.

## Những thao tác nên thay bằng cách khác

| Thao tác                                  | Vấn đề                                | Thay bằng                                          |
| ----------------------------------------- | ------------------------------------- | -------------------------------------------------- |
| `CREATE INDEX`                            | Chặn ghi suốt lúc build index         | `CREATE INDEX CONCURRENTLY`                        |
| `DROP INDEX`                              | `ACCESS EXCLUSIVE` trên bảng          | `DROP INDEX CONCURRENTLY`                          |
| `ADD FOREIGN KEY`, `ADD CHECK`            | Quét cả bảng trong lúc giữ lock       | Thêm với `NOT VALID`, sau đó `VALIDATE CONSTRAINT` |
| `ALTER COLUMN ... SET NOT NULL`           | Quét cả bảng dưới `ACCESS EXCLUSIVE`  | `CHECK ... NOT VALID`, `VALIDATE`, rồi `SET NOT NULL` |
| `ALTER COLUMN ... TYPE` (`int` → `bigint`) | Viết lại cả bảng và index            | Cột mới, ghi cả hai, backfill                      |
| `ADD COLUMN` với default volatile         | Viết lại cả bảng                      | Cột nullable, `SET DEFAULT`, backfill              |
| `RENAME COLUMN`, `DROP COLUMN`            | Pod đang chạy lỗi ngay                | Expand/contract                                    |

`ADD COLUMN ... DEFAULT 'VND'` với giá trị hằng số thì không sao, từ PostgreSQL 11 nó chỉ sửa metadata. Chỉ default kiểu `gen_random_uuid()` hay `clock_timestamp()` mới phải viết lại bảng.

`CREATE INDEX CONCURRENTLY` có hai điểm cần để ý. Nó không chạy được trong transaction, nên phải tắt transaction cho riêng migration đó (`pgm.noTransaction()` trong node-pg-migrate, `config = { transaction: false }` trong Knex). Nếu lỗi giữa chừng, nó để lại một index `INVALID`, và `IF NOT EXISTS` vẫn coi như index đã có. Nên trước khi tạo, hãy drop index cùng tên nếu có, để migration chạy lại được an toàn.

Còn `NOT NULL` trên bảng lớn thì tách thành ba migration:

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

Migration 1 và 2 phải nằm ở hai transaction khác nhau. Nếu chung một transaction, lock mạnh của bước 1 bị giữ trong lúc bước 2 quét bảng, coi như mất công tách. Foreign key cũng làm y như vậy: `ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID`, rồi `VALIDATE CONSTRAINT`.

## Backfill theo batch

Một câu `UPDATE orders SET total_amount = total` trên vài chục triệu dòng là một transaction khổng lồ: giữ row lock tới lúc commit, WAL tăng vọt làm replica bị lag, lỗi ở 95% là rollback toàn bộ. Mình không để backfill trong migration mà tách ra một script chạy từng batch nhỏ:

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

Phân trang theo `id` thay vì `OFFSET`, nên batch sau không phải quét lại phần đã qua. Mỗi batch là một câu lệnh, tức một transaction ngắn, row lock được nhả sau vài mili giây. Điều kiện `total_amount IS NULL` giúp chạy lại bao nhiêu lần cũng không sao. Script này chạy từ một chỗ duy nhất, ví dụ một Kubernetes Job, chứ không chạy trên mọi replica.

## Chạy migration một lần, trước khi rollout

Mình không chạy migration trong lệnh start của container (`pnpm migrate && node dist/server.js`). Có 5 replica là 5 process tranh nhau migrate, migration chậm làm startup probe fail, lỗi một lần là mọi pod crash-loop, và user database của app phải có quyền DDL dù bình thường nó không cần.

Thay vào đó, migration là một bước riêng chạy trước khi deploy app: một step trong CI, một Kubernetes Job dùng cùng image, hoặc Helm hook `pre-upgrade`. Migration lỗi thì pipeline dừng, bản cũ vẫn phục vụ bình thường. node-pg-migrate và Knex đều có sẵn lock để hai pipeline chạy chồng nhau không cùng migrate một lúc. Tool không có thì tự bọc bằng `pg_try_advisory_lock`.

Nếu dùng ORM sinh migration (Prisma, TypeORM...), nên đọc SQL nó sinh ra trước khi commit. Ví dụ đổi tên một field trong Prisma sẽ sinh ra `DROP COLUMN` rồi `ADD COLUMN`, tức là mất dữ liệu.

## Rollback thì đi tiếp, không quay lại

Hàm `down` trông như một lưới an toàn, nhưng trên production ít khi dùng được. `down` xoá `total_amount` là mất hết dữ liệu đã ghi từ deploy 1, còn hoàn tác một lần đổi kiểu là thêm một lần viết lại cả bảng.

Với expand/contract, schema ở mỗi bước đều chạy được với app version trước, nên có sự cố thì rollback app (`kubectl rollout undo`) là đủ, không phải đụng vào database. Migration sai thì viết một migration mới để sửa. Mình chỉ giữ `down` cho môi trường local.

## Checklist trước khi merge một migration

- Chạy được với cả app đang chạy và app sắp deploy.
- Có `lock_timeout`, `statement_timeout`, và runner retry khi gặp `55P03`.
- Không câu nào quét hay viết lại bảng lớn dưới `ACCESS EXCLUSIVE`.
- Index tạo bằng `CONCURRENTLY`, constraint thêm với `NOT VALID` rồi validate ở migration riêng.
- Đổi tên, xoá cột, đổi kiểu được tách thành nhiều lần deploy.
- Backfill nằm trong script chạy theo batch, không nằm trong migration.
- Đã thử trên dữ liệu cỡ production, không chỉ trên database dev trống.
- Chạy một lần trước khi rollout, không chạy lúc app khởi động.

Danh sách nghe thì dài, nhưng phần lớn migration hằng ngày chỉ là thêm cột hoặc thêm index, và với chúng thì nhớ `lock_timeout` với `CONCURRENTLY` là đủ. Expand/contract chỉ cần lôi ra khi thay đổi làm hỏng code đang chạy.
