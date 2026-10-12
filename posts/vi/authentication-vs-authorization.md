---
title: Phân biệt Authentication và Authorization
date: 2026-10-12
---
Authentication (xác thực) và authorization (phân quyền) nghe na ná nhau và thường đi cùng nhau, nhưng trả lời hai câu hỏi khác nhau: **bạn là ai?** và **bạn được phép làm gì?** Đây là ghi chú của mình từ một khoá học back-end trên Coursera, viết lại theo cách hiểu của mình.

---

## Vì sao API cần cả hai

API cho phép các client bên thứ ba truy cập dữ liệu backend của bạn. Nếu không bảo vệ đúng cách, ai cũng có thể đọc thông tin nhạy cảm hoặc sửa đổi dữ liệu. Và kể cả khi một client đã được phép truy cập, bạn vẫn cần kiểm soát ai được làm gì. Đó là việc của authentication và authorization.

## Authentication: bạn là ai?

Authentication là quá trình kiểm tra thông tin đăng nhập (credentials) của người dùng.

Ví dụ quen thuộc nhất là đăng nhập vào một website bằng username và password. Khi thông tin khớp, website nhận ra bạn và lưu một vài cookie trong trình duyệt. Ở các trang tiếp theo, trình duyệt gửi kèm những cookie đó trong header của HTTP request. Server đối chiếu chúng với dữ liệu session phía server, nên sẽ không hỏi lại thông tin đăng nhập cho đến khi bạn đăng xuất.

Với API, cách phổ biến là **xác thực bằng token**, gồm hai bước:

1. Client gửi username và password để định danh, API server trả về một **bearer token**.
2. Client gửi kèm token đó trong mọi lần gọi API. Server kiểm tra token rồi mới quyết định có cho request đi tiếp hay không.

```text
Bước 1: lấy access token

Client                                  API server
  | --- POST /login (username, password) --> |
  |                                          | kiểm tra credentials
  | <------------ 200 { token } ------------ |

Bước 2: gọi API đã xác thực

  | --- GET /orders ----------------------> |
  |     Authorization: Bearer <token>       | kiểm tra token
  | <------------ 200 data ---------------- |
```

Nếu thông tin đăng nhập hoặc token không hợp lệ, server trả về **`401 Unauthorized`**. Dù tên là "Unauthorized", mã này thực ra có nghĩa là *chưa xác thực*: server không biết bạn là ai.

Hãy hình dung ngày đầu đi làm ở công ty mới. Bạn nộp giấy tờ, hồ sơ và được cấp thẻ nhân viên. Từ đó trở đi, chỉ cần quẹt thẻ là vào được toà nhà. Tấm thẻ đó chính là token.

## Authorization: bạn được phép làm gì?

Có thẻ nhân viên không có nghĩa là bạn vào được mọi phòng trong công ty. Một số khu vực chỉ dành cho những người được cấp quyền. Authorization cũng vậy:

> Authentication cho bạn vào cửa, authorization cho bạn hành động.

Authorization diễn ra **sau** authentication. Nó kiểm tra xem người dùng có đủ quyền để thực hiện một tác vụ cụ thể hay không.

Phía server, việc này thường được làm bằng cách gán người dùng vào một hoặc nhiều nhóm (group, hay role). Sau khi xác minh token, code kiểm tra xem người dùng có thuộc nhóm được phép thực hiện hành động đó không. Nếu không, server trả về **`403 Forbidden`**: server biết bạn là ai, nhưng bạn không được phép làm việc này.

Viết thành middleware Express bằng TypeScript sẽ trông như sau:

```ts
// Authentication: ai đang gọi?
const authenticate: RequestHandler = (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '')
  const user = token && verifyToken(token)
  if (!user) return res.status(401).json({ message: 'Unauthorized' })
  req.user = user
  next()
}

// Authorization: người này có được làm không?
const requireGroup = (group: string): RequestHandler => (req, res, next) => {
  if (!req.user.groups.includes(group)) {
    return res.status(403).json({ message: 'Forbidden' })
  }
  next()
}

app.delete('/menu-items/:id', authenticate, requireGroup('Manager'), deleteMenuItem)
```

## Tóm tắt

|                    | Authentication                  | Authorization                    |
| ------------------ | ------------------------------- | -------------------------------- |
| Câu hỏi            | Bạn là ai?                      | Bạn được phép làm gì?            |
| Thời điểm          | Trước                           | Sau authentication               |
| Dựa trên           | Credentials, token              | Group, role, permission          |
| Khi thất bại       | `401 Unauthorized`              | `403 Forbidden`                  |
| Ví dụ văn phòng    | Vào được toà nhà                | Mở được một phòng cụ thể         |
