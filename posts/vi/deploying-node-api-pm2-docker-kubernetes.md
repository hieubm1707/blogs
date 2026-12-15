---
title: 'Deploy Node.js API: PM2, Docker hay Kubernetes?'
date: 2024-08-13
---
Một API Node.js viết xong thì có khá nhiều cách đưa lên production: chạy PM2 trên một con VPS, đóng gói bằng Docker, hoặc lên hẳn Kubernetes. Mỗi cách đều có chỗ hay và cái giá phải trả. Bài này mình ghi lại cách mình nhìn ba lựa chọn đó, kèm vài lưu ý để tránh mấy lỗi hay gặp khi deploy.

---

## Làm hai việc này trước đã

Dù chạy bằng gì thì app cũng sẽ bị dừng và khởi động lại rất thường xuyên: mỗi lần deploy, mỗi lần scale, mỗi lần server restart. Nên có hai thứ cần làm sẵn trong code trước khi bàn đến công cụ.

**Graceful shutdown.** Khi nhận `SIGTERM`, app không nên thoát ngay. Nó cần ngừng nhận request mới, chờ các request đang chạy xong, đóng kết nối Postgres, Redis rồi mới exit. Thiếu bước này thì mỗi lần deploy sẽ có vài request bị cắt ngang giữa chừng, và nếu xui thì đó là request thanh toán.

```ts
process.on('SIGTERM', async () => {
  shuttingDown = true // /readyz starts returning 503
  await sleep(5000) // give the load balancer time to stop routing here

  setTimeout(() => process.exit(1), 20_000).unref() // never hang forever
  server.close(async () => {
    await Promise.allSettled([pool.end(), redis.quit()])
    process.exit(0)
  })
})
```

**Health check tách làm hai.** `/healthz` (liveness) chỉ trả lời "process còn sống không". `/readyz` (readiness) mới kiểm tra Postgres và Redis. Lý do là nếu DB sập mà liveness lại check DB, hệ thống sẽ restart toàn bộ instance liên tục, trong khi restart app thì có sửa được DB đâu. Readiness fail thì instance chỉ tạm thời không nhận traffic, đợi DB lên lại là chạy tiếp.

## PM2 trên VPS

Đây là cách nhanh nhất: cài Node, PM2, đặt nginx phía trước làm reverse proxy là chạy được. Cấu hình PM2 gói gọn trong một file:

```js
// ecosystem.config.js
module.exports = {
  apps: [
    {
      name: 'api',
      script: 'dist/server.js',
      instances: 'max', // one process per CPU core
      exec_mode: 'cluster',
      max_memory_restart: '500M',
      kill_timeout: 25000 // longer than the graceful shutdown above
    }
  ]
}
```

Deploy bản mới thì dùng `pm2 reload api` chứ không dùng `restart`. `reload` thay lần lượt từng process nên không có lúc nào cả app ngừng phục vụ. Thêm hai việc hay bị quên: chạy `pm2 startup` và `pm2 save` để app tự lên lại khi server reboot, và cài `pm2-logrotate`, vì mặc định log của PM2 cứ phình mãi cho đến khi đầy ổ.

**Ưu điểm:** đơn giản, rẻ, một con VPS vài USD mỗi tháng là đủ. Có lỗi thì SSH vào xem log là thấy ngay.

**Nhược điểm:**

- Môi trường do tay mình dựng nên khó tái tạo. Node trên server một version, máy dev một version, đến lúc dựng server thứ hai lại phải nhớ xem lần trước đã cài những gì.
- Cluster mode chạy nhiều process, mỗi process có bộ nhớ riêng. Session, cache hay rate limit lưu trong memory sẽ không đồng bộ giữa các process, nên phải đưa hết ra Redis.
- Muốn chạy trên nhiều server thì load balancer, deploy, rollback đều phải tự lo.

**Hợp với:** side project, MVP, team nhỏ, một hai server, traffic vừa phải.

## Docker

Docker đóng gói app cùng runtime thành một image: build một lần, chạy ở đâu cũng giống nhau. Phần quan trọng nhất là Dockerfile, mình hay dùng multi-stage để image cuối chỉ còn code đã build và dependency production:

```dockerfile
FROM node:20-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm prune --prod

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/server.js"]
```

Vài lỗi rất hay gặp với Docker:

- **`CMD ["npm", "start"]`**: npm không chuyển `SIGTERM` xuống cho process Node một cách đáng tin cậy, nên phần graceful shutdown ở trên không bao giờ chạy và container bị kill sau 10 giây. Hãy gọi thẳng `node`.
- **Chạy bằng root**: image `node` có sẵn user `node`, chỉ cần thêm `USER node`.
- **Thiếu `.dockerignore`**: `node_modules`, `.git`, `.env` bị copy luôn vào image. Image nặng đã đành, lộ cả secret.
- **Deploy bằng tag `latest`**: đến lúc cần rollback mới phát hiện không biết server đang chạy bản nào. Nên tag image theo git commit.

Với môi trường dev, Docker Compose rất tiện: một lệnh `docker compose up` là có đủ API, Postgres, Redis. Chạy production trên một server bằng Compose cũng hoàn toàn ổn nếu hệ thống chưa lớn.

**Ưu điểm:** môi trường giống nhau từ máy dev đến production, rollback chỉ là chạy lại image cũ. Sau này muốn chuyển sang Kubernetes hay các dịch vụ chạy container (ECS, Cloud Run, Fly.io...) thì vẫn dùng lại được image.

**Nhược điểm:** phải học thêm Docker, build image mất thời gian hơn. Chạy một server bằng Compose vẫn chưa có autoscale hay tự chuyển sang server khác khi máy chết.

## Kubernetes

Kubernetes giải quyết phần mà hai cách trên phải tự làm: rolling update, tự restart container lỗi, tự scale theo tải (HPA), quản lý config và secret. Với API thì đoạn quan trọng nhất trong Deployment là probe và resource:

```yaml
containers:
  - name: api
    image: registry.example.com/api:3f9df4f # tag by commit, never latest
    resources:
      requests: { cpu: 250m, memory: 256Mi }
      limits: { memory: 512Mi }
    readinessProbe:
      httpGet: { path: /readyz, port: 3000 }
      periodSeconds: 5
    livenessProbe:
      httpGet: { path: /healthz, port: 3000 }
      periodSeconds: 10
```

Không khai báo `resources` thì scheduler không biết xếp pod vào node nào cho hợp lý, và HPA cũng không có số liệu để scale.

Hai lời khuyên mình thấy đáng nhất khi dùng Kubernetes:

- **Giữ Postgres ở ngoài cluster**, dùng dịch vụ managed như RDS hay Cloud SQL. Backup, failover, nâng version đều là việc khó, mà chạy stateful workload trong Kubernetes đòi hỏi khá nhiều kinh nghiệm vận hành.
- **Không chạy migration lúc app khởi động.** Có 5 pod thì 5 pod cùng chạy migration một lúc. Hãy tách migration ra một Job hoặc một bước trong CI chạy trước khi deploy.

**Ưu điểm:** scale và tự phục hồi gần như tự động, deploy không downtime là mặc định, chạy nhiều service vẫn quản lý được.

**Nhược điểm:** học khó, nhiều YAML, tốn tiền cho control plane và các node. Quan trọng nhất là cần người hiểu nó để vận hành. Với team nhỏ, thời gian vật lộn với cluster nhiều khi còn nhiều hơn thời gian làm sản phẩm.

## So sánh nhanh

|                    | PM2 + VPS                 | Docker (Compose)             | Kubernetes                    |
| ------------------ | ------------------------- | ---------------------------- | ----------------------------- |
| Thời gian setup    | Vài giờ                   | Nửa ngày đến một ngày        | Vài ngày trở lên              |
| Chi phí            | Thấp nhất                 | Thấp                         | Cao hơn hẳn                   |
| Môi trường đồng bộ | Kém                       | Tốt                          | Tốt                           |
| Scale              | Thủ công, theo số core    | Thủ công                     | Tự động                       |
| Zero-downtime      | `pm2 reload`              | Phải tự làm                  | Có sẵn                        |
| Cần kỹ năng ops    | Ít                        | Trung bình                   | Nhiều                         |

## Mình sẽ chọn thế nào

- **Mới bắt đầu, một server:** Docker Compose nếu đã quen Docker, không thì PM2 cũng hoàn toàn ổn. Một con VPS phục vụ được nhiều người dùng hơn bạn nghĩ.
- **Đã có vài service, cần môi trường đồng bộ:** Docker, chạy trên một dịch vụ container managed để khỏi tự quản lý server.
- **Nhiều service, traffic biến động, và có người vận hành:** Kubernetes, tốt nhất là bản managed (EKS, GKE...).
- **Công ty đã có sẵn cluster và team platform:** cứ dùng, đừng tự dựng riêng.

Mình không chọn Kubernetes chỉ để chuẩn bị cho chuyện scale sau này. Một app viết đúng hai việc ở đầu bài (graceful shutdown, health check) và đóng gói bằng Docker thì lúc cần chuyển sang Kubernetes cũng không tốn mấy công.
