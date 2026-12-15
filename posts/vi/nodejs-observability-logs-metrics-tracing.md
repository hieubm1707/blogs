---
title: 'Observability cho Node.js API: logs, metrics và tracing'
date: 2026-03-18
---
API pass hết test vẫn có thể chậm với riêng một nhóm người dùng, hoặc thỉnh thoảng lỗi một giao dịch mà không ai biết vì sao. Không có log, metrics và trace tử tế thì lúc đó chỉ còn cách đoán. Bài này mình ghi lại những thứ mình thấy một Node.js API nên có ngay từ đầu, và cách nối chúng lại với nhau để debug cho nhanh.

---

## Mỗi loại dùng để làm gì

Ba thứ này hay bị gọi chung là "monitoring", nhưng mỗi loại trả lời một câu hỏi khác nhau:

|         | Trả lời câu hỏi                             | Chi phí                   |
| ------- | ------------------------------------------- | ------------------------- |
| Metrics | Có vấn đề không, từ lúc nào, nặng cỡ nào?   | Rẻ, dữ liệu đã gộp sẵn    |
| Traces  | Request chậm hay lỗi ở bước nào?            | Vừa, thường phải sampling |
| Logs    | Vì sao lỗi xảy ra với đúng request này?     | Đắt nhất, chi tiết nhất   |

Khi debug, mình thường đi theo đúng thứ tự đó: alert p99 latency bắn lên, mở một trace chậm trong khoảng thời gian đó, rồi tìm log theo `trace_id` của trace để xem lỗi cụ thể. Muốn đi được như vậy thì ba loại phải dùng chung định danh: cùng một tên service, và dòng log nào cũng có `trace_id`.

## Logs: JSON có cấu trúc với pino

Một dòng log nên là một object có field, không phải một câu văn. `Payment 812 failed for order 1042` thì chỉ grep được, còn `{"msg":"payment failed","paymentId":"812","orderId":1042}` thì lọc, group và đếm được. Mình dùng `pino` vì nó ghi JSON và đủ nhanh để không ảnh hưởng latency.

```ts
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  formatters: {
    level: (label) => ({ level: label }) // "info" instead of 30
  },
  // add the request id to every line logged during a request
  mixin: () => {
    const ctx = requestContext.getStore() // an AsyncLocalStorage
    return ctx ? { reqId: ctx.requestId } : {}
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      '*.password',
      '*.token'
    ],
    censor: '[REDACTED]'
  }
})

logger.error({ err, paymentId: payment.id }, 'payment provider call failed')
```

Request id thì để `pino-http` lo: nó sinh id cho mỗi request, hoặc nhận `X-Request-Id` từ nginx hay gateway phía trước, và mình trả id đó lại cho client trong response header. Những hàm nằm sâu bên trong không có `req` thì lấy id qua `AsyncLocalStorage`, chính là phần `mixin` ở trên.

Vài nguyên tắc mình thấy nên giữ:

- **Log lỗi đúng một lần**, ở error handler, kèm stack. Tầng nào cũng log rồi throw lại thì một lỗi thành năm dòng, đếm lỗi không còn đúng nữa.
- **Không log body, email, số điện thoại, dữ liệu thẻ.** Chỉ log id (`userId`, `orderId`). `redact` chỉ là lưới an toàn cho những field đã biết tên, không thay được việc chọn field cẩn thận.
- **Để `LOG_LEVEL` trong biến môi trường**, lúc cần điều tra thì bật `debug` mà không phải sửa code.
- **Ghi ra stdout** và để PM2, Docker hay agent trên Kubernetes chuyển log đi. Nếu app tự gửi log qua mạng thì lúc log backend chậm, API cũng chậm theo.

Ngoài ra đừng dùng `console.log` trên production: không có level, không ra JSON, và với object lớn thì chậm.

## Metrics: RED và histogram

Với API, mình đo theo RED: **Rate** (số request mỗi giây), **Errors** (số request lỗi), **Duration** (phân phối latency). Chỉ một histogram thời gian xử lý request với `prom-client` là có đủ cả ba:

```ts
const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_class'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
})

app.use((req, res, next) => {
  const end = httpDuration.startTimer()
  res.on('finish', () => {
    // route template (/orders/:id), never the raw URL
    const route = req.route ? req.baseUrl + req.route.path : 'unmatched'
    const statusClass = `${Math.floor(res.statusCode / 100)}xx`
    end({ method: req.method, route, status_class: statusClass })
  })
  next()
})
```

Phần cần để ý nhất là label. Mỗi tổ hợp giá trị label là một time series riêng mà Prometheus phải lưu. Nếu dùng URL thô thì `/orders/1`, `/orders/2` và mọi id từng được gọi đều thành series riêng, bộ nhớ cứ tăng đến khi Prometheus sập, hoặc hoá đơn dịch vụ managed tăng vọt. Route template chỉ có vài chục giá trị, `status_class` có năm giá trị, còn mấy đường dẫn rác từ scanner thì gom chung vào `unmatched`. User id, order id hay email không bao giờ nên làm label, chỗ của chúng là log và trace.

Khi xem latency thì nhìn p95, p99 chứ đừng nhìn trung bình. Giả sử 98 request mất 50 ms và 2 request mất 5 giây: trung bình là 149 ms, nhìn rất ổn, trong khi 2% người dùng phải chờ 5 giây. Histogram còn có lợi là số đếm theo bucket cộng được qua nhiều instance rồi mới tính percentile, còn percentile tính sẵn ở từng process thì không gộp lại được. Nên đặt một ranh giới bucket đúng ở mục tiêu của mình, ví dụ SLO là 500 ms thì phải có bucket `0.5`.

Thêm `collectDefaultMetrics()` để có CPU, memory và event loop lag. Nếu dùng Postgres thì mình sẽ thêm một gauge cho `pool.waitingCount`: số này lớn hơn 0 quá vài giây nghĩa là request đang xếp hàng chờ connection, thường là lý do khi mọi route cùng chậm một lúc. Endpoint `/metrics` nên chạy trên port riêng, không public ra ngoài.

## Tracing với OpenTelemetry

Một trace là cây các bước xử lý của một request, mỗi bước là một span. Nhìn trace thì thấy ngay thời gian nằm ở đâu:

```text
POST /orders/:id/pay                        420 ms
├─ pg SELECT orders                           4 ms
├─ POST api.provider.example/charges        378 ms
└─ pg COMMIT                                 12 ms
```

Ở đây 378 trên 420 ms là do provider thanh toán, tìm trong log hay dashboard thì khó ra câu trả lời nhanh như vậy.

OpenTelemetry là chuẩn mở, instrument một lần rồi gửi về backend nào cũng được. Với auto-instrumentation thì phần setup khá ngắn:

```ts
// must run before express, pg, ioredis, kafkajs... are loaded
const sdk = new NodeSDK({
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-http': {
        // health checks would be most of your traces
        ignoreIncomingRequestHook: (req) =>
          req.url === '/healthz' || req.url === '/readyz'
      }
    })
  ]
})

sdk.start()
```

Auto-instrumentation patch các thư viện ngay lúc chúng được import, nên file này phải chạy trước app. Cách chắc ăn là dùng flag của Node: `node --require ./dist/instrumentation.js dist/server.js` (build ESM thì dùng `--import`). Tên service, endpoint của Collector và tỉ lệ sampling để trong biến môi trường `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACES_SAMPLER`. Nhớ gọi `sdk.shutdown()` trong graceful shutdown, vì span được gửi theo batch, không flush thì mất mấy span cuối. Các package SDK của OTel JS vẫn thay đổi khá nhiều giữa các bản, nên pin version.

Vài điểm mình thấy đáng làm ngay:

- **Gắn trace id vào log.** Instrumentation cho pino có sẵn trong bộ auto-instrumentations, nó tự thêm `trace_id` và `span_id` vào mọi dòng log. Trên Grafana, cấu hình link từ `trace_id` trong Loki sang Tempo là đi qua lại giữa log và trace được.
- **Propagation.** Qua HTTP, trace context đi trong header `traceparent` (chuẩn W3C) và instrumentation tự gắn, tự đọc. Với Kafka, instrumentation của `kafkajs` ghi `traceparent` vào message header để consumer nối tiếp trace. Chỗ hay bị đứt là outbox: relay publish sau, không còn context của request, nên cần lưu `traceparent` cùng dòng outbox rồi publish trong đúng context đó (xem thêm [Kafka retry patterns](/vi/posts/kafka-retry-patterns)).
- **Span thủ công cho bước nghiệp vụ quan trọng**, như lần charge qua provider, bằng `tracer.startActiveSpan`. Auto-instrumentation chỉ thấy HTTP call và query, không biết đó là bước gì.
- **Sampling.** Bắt đầu với head sampling khoảng 10% (`parentbased_traceidratio`). Đến khi thấy trace mình cần lại toàn là trace bị bỏ thì mới chuyển sang tail sampling ở Collector để giữ mọi trace lỗi và trace chậm.

## Nên alert trên cái gì

Alert phải có nghĩa là người dùng đang bị ảnh hưởng và cần có người xử lý. CPU cao thì chưa chắc: một batch job chạy 90% CPU có thể hoàn toàn bình thường, còn một process bị treo ở 2% CPU thì không phục vụ được ai. Nên mình alert trên những gì người dùng thấy, tức tỉ lệ 5xx và p99 latency so với SLO. Metrics tài nguyên để trên dashboard phục vụ việc chẩn đoán.

Với SLO kiểu "99.9% request thành công trong 30 ngày", phần 0.1% còn lại là error budget. Alert theo burn rate (budget đang bị tiêu nhanh gấp bao nhiêu lần cho phép, ví dụ 14.4 lần, xét trên cả cửa sổ 1 giờ và 5 phút) sẽ bắt được sự cố thật mà không bắn vì một phút xấu đơn lẻ.

Thêm hai nguyên tắc nhỏ: mỗi alert phải dẫn tới một hành động cụ thể, không thì đổi thành ticket. Và mỗi alert nên link tới một runbook ngắn: nên xem dashboard nào trước, nguyên nhân hay gặp là gì, rollback hay scale ra sao. Alert bắn nhiều mà không ai cần làm gì thì mọi người sẽ quen bỏ qua, kể cả lúc có sự cố thật.

## Tự host hay dùng managed

| Nhu cầu  | Tự host                          | Managed                           |
| -------- | -------------------------------- | --------------------------------- |
| Metrics  | Prometheus + Alertmanager        | Grafana Cloud, Datadog, New Relic |
| Logs     | Loki (+ Alloy hoặc Fluent Bit)   | Như trên                          |
| Traces   | Tempo hoặc Jaeger                | Như trên                          |
| UI       | Grafana                          | Có sẵn                            |
| Pipeline | OpenTelemetry Collector          | Collector hoặc agent của vendor   |

**Tự host** tốn server và nhất là thời gian: nâng cấp, cấu hình retention, xử lý lúc Prometheus hết bộ nhớ. Hợp khi team đã quen vận hành hạ tầng, hoặc dữ liệu bắt buộc phải nằm trong mạng nội bộ.

**Managed** tốn tiền và chi phí tăng theo lượng dữ liệu. Grafana Cloud có free tier đủ dùng cho một API nhỏ. Datadog thì dễ dùng nhưng hoá đơn tăng nhanh theo lượng log và số custom metrics. Dù chọn bên nào thì hai thứ đẩy chi phí lên nhiều nhất vẫn là label có cardinality cao và log quá nhiều.

Vì app chỉ xuất ra Prometheus metrics, OTLP và JSON ra stdout, nên đổi từ bên này sang bên kia chủ yếu là sửa cấu hình Collector hay agent, không phải sửa code.

## Mình sẽ bắt đầu với gì

Nếu dựng một API mới, ngày đầu mình sẽ chỉ làm mấy việc này:

- Log JSON bằng pino ra stdout, có request id, có `redact` cho header auth, cookie, mật khẩu, token.
- Một histogram HTTP với label là route template, cộng default metrics và số query đang chờ connection.
- OTel auto-instrumentation load bằng `--require`, head sampling 10%, `trace_id` có trong log.
- Hai alert: tỉ lệ 5xx và p99 latency so với SLO, mỗi cái có một runbook ngắn.

Về stack, team nhỏ thì mình chọn free tier của Grafana Cloud cho nhanh, vì lúc đầu thời gian vận hành đắt hơn tiền. Tail sampling, span thủ công khắp nơi hay dashboard thật chi tiết thì để sau, khi đã biết mình thực sự cần nhìn vào đâu.
