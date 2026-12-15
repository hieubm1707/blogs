---
title: 'JWT: chỉ dùng access token hay thêm refresh token?'
date: 2024-05-22
---
Trong [ghi chú về JWT](/vi/posts/json-web-token) mình mới liệt kê access token và refresh token khác nhau thế nào. Bài này mình nói thêm về hai cách thiết kế hay gặp khi làm login bằng JWT: chỉ dùng một access token sống lâu kèm blacklist trong Redis, hoặc dùng access token ngắn hạn đi cùng refresh token lưu trong database. Mỗi cách có cái giá riêng, và cuối bài là cách mình hay chọn.

---

## Vì sao JWT khó thu hồi

JWT được ký chứ không được mã hoá. Server kiểm tra token bằng cách tính lại chữ ký và xem `exp`, không cần hỏi database. Đó là điểm mạnh của JWT, nhưng cũng chính là lý do nó khó thu hồi: server không lưu gì về token đã phát hành, nên không có gì để xoá khi user logout hay khi token bị lộ.

Hai cách bên dưới là hai cách giải quyết chuyện đó.

## Cách A: chỉ có access token, thu hồi bằng blacklist trong Redis

Login trả về một JWT sống lâu, ví dụ 7 ngày. Khi cần thu hồi trước hạn, server ghi `jti` (id riêng của từng token) vào Redis, và mọi request đều hỏi Redis sau khi verify chữ ký.

```text
Client                     API                              Redis
  | -- login ------------> | ký JWT, exp = 7 ngày, jti = abc  |
  | -- GET /orders ------> | verify chữ ký                    |
  |                        | -- MGET bl:abc ... ------------> | (nil)
  | -- logout -----------> | -- SET bl:abc EX <còn lại> ----> |
  | -- GET /orders (cũ) -> | chữ ký vẫn hợp lệ                |
  |                        | -- MGET bl:abc ... ------------> | "1" -> 401
```

Key trong blacklist chỉ cần sống bằng thời gian token còn dùng được, tức là `exp - now`. Hết thời gian đó thì `jwt.verify` tự từ chối token và Redis tự xoá key.

Muốn "đăng xuất khỏi mọi thiết bị" thì blacklist từng `jti` không được, vì server không biết mình đã phát hành những token nào. Cách đơn giản hơn là lưu một mốc thời gian cho mỗi user và từ chối mọi token có `iat` cũ hơn mốc đó. Cả hai kiểm tra gộp vào một lần gọi Redis:

```ts
async function isRevoked(claims: AccessClaims): Promise<boolean> {
  // one round trip for both checks
  const [blacklisted, validAfter] = await redis.mget(
    `bl:${claims.jti}`,
    `user:${claims.sub}:tokens_valid_after`
  )
  return (
    blacklisted !== null ||
    (validAfter !== null && claims.iat < Number(validAfter))
  )
}

// logout: keep the jti only as long as the token could still be used
const secondsLeft = claims.exp - Math.floor(Date.now() / 1000)
if (secondsLeft > 0) await redis.set(`bl:${claims.jti}`, '1', 'EX', secondsLeft)
```

**Ưu điểm:** dễ hiểu, ít code, thu hồi có hiệu lực ngay lập tức.

**Nhược điểm:**

- Request nào cũng phải gọi Redis, nên JWT không còn stateless nữa. Lúc này bạn đang có một session store, chỉ là đi đường vòng.
- Redis thành dependency bắt buộc của auth. Redis chết thì phải chọn: trả 503 cho mọi request (cả API sập), hoặc bỏ qua bước kiểm tra (token đã logout lại dùng được tới khi hết hạn, tối đa 7 ngày).
- Token sống lâu nên nếu bị lộ qua log hay từ một thiết bị bị mất, nó dùng được nhiều ngày. Muốn user không phải login lại thì token phải sống lâu, muốn giảm rủi ro thì token phải sống ngắn. Một token không làm được cả hai.

**Hợp với:** tool nội bộ, trang admin sau VPN, nơi không cần giữ đăng nhập cả tháng và TTL có thể ngắn.

## Cách B: access token ngắn hạn và refresh token lưu trong DB

Cách này tách làm hai loại token:

- **Access token:** JWT sống khoảng 15 phút, verify không cần I/O. Request bình thường không đụng tới Redis hay database.
- **Refresh token:** một chuỗi ngẫu nhiên (không cần là JWT), sống khoảng 30 ngày, chỉ dùng ở `POST /auth/refresh`. Server lưu hash SHA-256 của nó trong database, nên thu hồi chỉ là update một dòng.

```text
Client                         API                          Postgres
  | -- login --------------->  | -- INSERT RT1 -------------> |
  | <-- AT1 + cookie rt=RT1 -  |                              |
  | -- GET /orders (AT1) --->  | verify chữ ký, không I/O     |
  |          ... 15 phút sau, AT1 hết hạn ...                 |
  | -- GET /orders (AT1) --->  | 401                          |
  | -- POST /auth/refresh -->  | -- rotate RT1 -> RT2 ------> |
  | <-- AT2 + cookie rt=RT2 -  |                              |
```

Refresh token là 32 byte ngẫu nhiên nên không cần bcrypt như password, SHA-256 là đủ và còn tìm được dòng qua unique index. Chỉ cần đừng lưu token thô, vì lộ một bản dump database là lộ luôn mọi session đang sống.

### Rotation và phát hiện reuse

Mỗi lần refresh, server thu hồi token cũ và phát hành token mới trong cùng một "family" (một family là một lần login). Lợi ích là phát hiện được token bị đánh cắp: nếu một token **đã được rotate** lại được gửi lên, nghĩa là có hai bên đang giữ bản sao. Server không biết ai là user thật, nên thu hồi cả family và cả hai đều phải login lại.

Phần cốt lõi là một transaction có `SELECT ... FOR UPDATE`, để hai request refresh cùng lúc với cùng một token phải chạy lần lượt:

```sql
BEGIN;
-- lock the row: concurrent refreshes with the same token run one after another
SELECT id, user_id, family_id, revoked_at, replaced_by
  FROM refresh_tokens
 WHERE token_hash = :hash AND expires_at > now()
   FOR UPDATE;

-- normal case: still active, issue the next token in the same family
INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
VALUES (:new_id, :user_id, :new_hash, :family_id, now() + interval '30 days');
UPDATE refresh_tokens SET revoked_at = now(), replaced_by = :new_id
 WHERE id = :id;

-- reuse case: replaced_by already set, kill the whole session
UPDATE refresh_tokens SET revoked_at = now()
 WHERE family_id = :family_id AND revoked_at IS NULL;
COMMIT;
```

Có một trường hợp hợp lệ nhìn y hệt reuse: user mở hai tab và cả hai cùng refresh. Hai tab gửi cùng RT1, tab đầu rotate thành công, tab sau gửi lên một token vừa bị rotate. Không xử lý thì user bị đăng xuất chỉ vì mở hai tab. Mình xử lý ở cả hai phía: client gom các lần refresh đồng thời thành một request (single-flight), còn server cho một khoảng grace ngắn, khoảng 10 giây, trong đó token vừa rotate vẫn đổi được access token mới nhưng không nhận refresh token mới.

Refresh token nên nằm trong cookie với các option sau, để JavaScript không đọc được và nó chỉ được gửi tới đúng một endpoint:

```ts
res.cookie('rt', refreshToken, {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/auth/refresh', // never sent with normal API calls
  maxAge: 30 * 24 * 3600 * 1000
})
```

Lúc refresh cũng là lúc nên kiểm tra lại user: user bị khoá thì không cấp access token mới nữa.

**Ưu điểm:** request bình thường vẫn stateless, liệt kê và thu hồi được session theo từng thiết bị, phát hiện được refresh token bị đánh cắp.

**Nhược điểm:** nhiều code hơn hẳn (rotation, race giữa các tab, dọn bảng định kỳ). Thu hồi refresh token không giết được access token đã phát hành, nên sau khi logout, access token cũ vẫn dùng được tối đa 15 phút.

**Hợp với:** hầu hết app có người dùng thật, cả web lẫn mobile.

## Kết hợp B với một denylist nhỏ

Khi 15 phút là quá lâu, ví dụ tài khoản bị chiếm hay admin khoá user, có thể lấy lại ý tưởng `tokens_valid_after` của cách A, nhưng có hai khác biệt. Key chỉ được ghi khi có sự cố và chỉ sống đúng bằng TTL của access token, nên denylist luôn rất nhỏ. Và chỉ kiểm tra nó ở vài route nhạy cảm như thanh toán, đổi email hay các thao tác admin.

Nếu Redis chết thì các route đó bỏ qua bước kiểm tra, và trường hợp xấu nhất cũng chỉ quay về cửa sổ 15 phút của cách B, không làm sập cả API như cách A.

## Client lưu token ở đâu

| Nơi lưu         | XSS (script lạ chạy trong trang)               | CSRF (site khác gửi request thay user)   |
| --------------- | ---------------------------------------------- | ---------------------------------------- |
| `localStorage`  | Script đọc được token và gửi đi nơi khác       | Không ảnh hưởng                          |
| Bộ nhớ JS       | Gọi được API khi trang mở, khó mang token đi   | Không ảnh hưởng                          |
| HttpOnly cookie | Script không đọc được                          | Cookie tự gửi kèm, cần SameSite          |

Với SPA, mình để access token trong bộ nhớ và refresh token trong HttpOnly cookie như trên. Reload trang thì bộ nhớ trống, nên app gọi `/auth/refresh` một lần lúc khởi động. Mình không để refresh token trong `localStorage`, vì chỉ một lỗi XSS là mất credential 30 ngày thay vì 15 phút. App mobile thì lưu refresh token trong Keychain hoặc Keystore.

## So sánh nhanh

|                            | A: JWT dài hạn + blacklist | B: JWT ngắn + refresh trong DB | B + denylist              |
| -------------------------- | -------------------------- | ------------------------------ | ------------------------- |
| I/O mỗi request            | 1 lần gọi Redis            | Không                          | Chỉ ở route nhạy cảm      |
| Thu hồi có hiệu lực        | Ngay                       | Trong vòng 15 phút             | Ngay, ở chỗ cần           |
| Khi Redis chết             | API sập hoặc mất thu hồi   | Không ảnh hưởng                | Quay về cửa sổ 15 phút    |
| Token bị lộ                | Dùng được nhiều ngày       | 15 phút, refresh bị bắt reuse  | Như B                     |
| Session theo thiết bị      | Khó                        | Một câu query                  | Như B                     |
| Độ phức tạp                | Thấp                       | Trung bình                     | Trung bình, thêm Redis    |

## Mình sẽ chọn thế nào

- **App có người dùng thật, web hay mobile:** cách B. Mình thấy phần code thêm cho rotation là đáng, vì đổi lại request vẫn stateless và quản lý được session theo thiết bị.
- **Tool nội bộ, admin sau VPN:** cách A với TTL ngắn (khoảng một giờ) là đủ, nhất là khi Redis vốn đã có sẵn.
- **Gọi giữa các service với nhau:** không cần refresh token, dùng token ngắn hạn theo OAuth client credentials là gọn nhất.
- **Cần thu hồi ngay cho vài trường hợp cụ thể:** thêm denylist vào cách B, và chỉ đặt ở những route đó.

Dù chọn cách nào thì token cũng chỉ trả lời câu hỏi "bạn là ai". User được làm gì là một bước kiểm tra khác, mình có viết ở bài [Phân biệt Authentication và Authorization](/vi/posts/authentication-vs-authorization).
