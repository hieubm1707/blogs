---
title: 'Observability for a Node.js API: Logs, Metrics and Tracing'
date: 2026-03-18
---
An API that passes every test can still be slow for one group of users, or fail a transaction now and then without anyone knowing why. Without decent logs, metrics and traces, all you can do at that point is guess. These are my notes on what I think a Node.js API should have from the start, and how to connect the pieces so debugging goes faster.

---

## What each one is for

These three are often lumped together as "monitoring", but each answers a different question:

|         | Answers                                       | Cost                        |
| ------- | --------------------------------------------- | --------------------------- |
| Metrics | Is something wrong, since when, how badly?    | Cheap, already aggregated   |
| Traces  | Which step of the request is slow or failing? | Medium, usually sampled     |
| Logs    | Why did it fail for this exact request?       | Most expensive, most detail |

When debugging, I usually go in that order: a p99 latency alert fires, I open a slow trace from that time window, then look up the logs by that trace's `trace_id` to see the actual error. For that to work, all three have to share identifiers: the same service name everywhere, and a `trace_id` on every log line.

## Logs: structured JSON with pino

A log line should be an object with fields, not a sentence. `Payment 812 failed for order 1042` can only be grepped, while `{"msg":"payment failed","paymentId":"812","orderId":1042}` can be filtered, grouped and counted. I use `pino` because it writes JSON and is fast enough not to affect latency.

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

Let `pino-http` handle the request id: it generates one per request, or accepts an `X-Request-Id` from nginx or a gateway in front, and I send that id back to the client in a response header. Functions deep inside the code that have no `req` get the id through `AsyncLocalStorage`, which is what the `mixin` above does.

A few rules I think are worth keeping:

- **Log an error exactly once**, in the error handler, with the stack. If every layer logs and rethrows, one error becomes five lines and your error counts stop meaning anything.
- **Don't log bodies, emails, phone numbers or card data.** Log ids only (`userId`, `orderId`). `redact` is just a safety net for field names you already know about; it does not replace choosing fields carefully.
- **Keep `LOG_LEVEL` in an environment variable**, so you can turn on `debug` during an investigation without changing code.
- **Write to stdout** and let PM2, Docker or an agent on Kubernetes ship the logs. If the app sends logs over the network itself, a slow log backend makes the API slow too.

Also, don't use `console.log` in production: no levels, no JSON, and it is slow with large objects.

## Metrics: RED and a histogram

For an API, I measure RED: **Rate** (requests per second), **Errors** (failed requests), **Duration** (latency distribution). A single request duration histogram with `prom-client` covers all three:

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

The part to watch most is the labels. Every combination of label values is a separate time series that Prometheus has to store. Use the raw URL and `/orders/1`, `/orders/2` and every id ever requested each become their own series; memory keeps growing until Prometheus falls over, or the bill from a managed service jumps. A route template has a few dozen values, `status_class` has five, and junk paths from scanners all share `unmatched`. User ids, order ids or emails should never be labels; they belong in logs and traces.

When looking at latency, look at p95 and p99, not the average. Say 98 requests take 50 ms and 2 take 5 seconds: the average is 149 ms and looks fine, while 2% of users waited 5 seconds. Histograms have another advantage: bucket counts can be summed across instances before computing percentiles, while percentiles precomputed in each process can't be combined. Put a bucket boundary right at your target; if the SLO is 500 ms, you need a `0.5` bucket.

Add `collectDefaultMetrics()` to get CPU, memory and event loop lag. If you use Postgres, I would add a gauge for `pool.waitingCount`: if it stays above 0 for more than a few seconds, requests are queuing for a connection, which is often the reason every route gets slow at the same time. Serve `/metrics` on a separate port that is not public.

## Tracing with OpenTelemetry

A trace is the tree of steps that handled one request, and each step is a span. A trace shows right away where the time went:

```text
POST /orders/:id/pay                        420 ms
├─ pg SELECT orders                           4 ms
├─ POST api.provider.example/charges        378 ms
└─ pg COMMIT                                 12 ms
```

Here 378 of the 420 ms is the payment provider. Searching logs or dashboards rarely gets you that answer as quickly.

OpenTelemetry is an open standard: instrument once and send the data to any backend. With auto-instrumentation, the setup is short:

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

Auto-instrumentation patches libraries at the moment they are imported, so this file has to run before the app. The reliable way is a Node flag: `node --require ./dist/instrumentation.js dist/server.js` (use `--import` for an ESM build). Service name, Collector endpoint and sampling ratio go in the `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_TRACES_SAMPLER` environment variables. Remember to call `sdk.shutdown()` during graceful shutdown: spans are exported in batches, and without a flush you lose the last few. The OTel JS SDK packages still change quite a bit between releases, so pin the versions.

A few things I think are worth doing right away:

- **Put the trace id in your logs.** The pino instrumentation is part of the auto-instrumentations bundle and adds `trace_id` and `span_id` to every log line. In Grafana, configure a link from `trace_id` in Loki to Tempo and you can jump between logs and traces.
- **Propagation.** Over HTTP, the trace context travels in the W3C `traceparent` header, and the instrumentation sets and reads it for you. With Kafka, the `kafkajs` instrumentation writes `traceparent` into the message headers so the consumer continues the trace. The place it usually breaks is the outbox: the relay publishes later, without the request's context, so store `traceparent` with the outbox row and publish inside that context (see [Kafka retry patterns](/posts/kafka-retry-patterns)).
- **Manual spans for important business steps**, such as the charge through the provider, with `tracer.startActiveSpan`. Auto-instrumentation only sees HTTP calls and queries; it doesn't know what step they belong to.
- **Sampling.** Start with head sampling at around 10% (`parentbased_traceidratio`). Once you notice the traces you need are always the ones that got dropped, move to tail sampling in the Collector to keep every error trace and every slow trace.

## What to alert on

An alert should mean users are affected and someone needs to act. High CPU doesn't necessarily mean that: a batch job at 90% CPU can be perfectly normal, while a stuck process at 2% CPU serves nobody. So I alert on what users see, the 5xx ratio and p99 latency against the SLO. Resource metrics stay on dashboards for diagnosis.

With an SLO like "99.9% of requests succeed over 30 days", the remaining 0.1% is the error budget. A burn rate alert (how many times faster than allowed the budget is being spent, for example 14.4x, checked over both a 1 hour and a 5 minute window) catches real incidents without firing on a single bad minute.

Two small rules on top: every alert must lead to a concrete action, otherwise turn it into a ticket. And every alert should link to a short runbook: which dashboard to check first, the usual causes, how to roll back or scale. When alerts fire often and nobody needs to do anything, people learn to ignore them, including when there is a real incident.

## Self-hosted or managed

| Need     | Self-hosted                      | Managed                           |
| -------- | -------------------------------- | --------------------------------- |
| Metrics  | Prometheus + Alertmanager        | Grafana Cloud, Datadog, New Relic |
| Logs     | Loki (+ Alloy or Fluent Bit)     | Same as above                     |
| Traces   | Tempo or Jaeger                  | Same as above                     |
| UI       | Grafana                          | Built in                          |
| Pipeline | OpenTelemetry Collector          | Collector or the vendor's agent   |

**Self-hosted** costs servers and above all time: upgrades, retention settings, dealing with Prometheus running out of memory. It makes sense when the team already runs infrastructure, or when the data has to stay inside your network.

**Managed** costs money, and the cost grows with the amount of data. Grafana Cloud has a free tier that is enough for a small API. Datadog is easy to use, but the bill grows quickly with log volume and the number of custom metrics. Whichever you pick, the two things that drive cost the most are still high-cardinality labels and too many logs.

Since the app only emits Prometheus metrics, OTLP and JSON on stdout, switching from one to the other is mostly a change in the Collector or agent config, not in the code.

## What I would start with

For a new API, on day one I would only do these:

- JSON logs with pino to stdout, with a request id and `redact` for auth headers, cookies, passwords and tokens.
- One HTTP histogram labelled by route template, plus default metrics and the number of queries waiting for a connection.
- OTel auto-instrumentation loaded with `--require`, head sampling at 10%, `trace_id` in the logs.
- Two alerts: 5xx ratio and p99 latency against the SLO, each with a short runbook.

For the stack, with a small team I would pick the Grafana Cloud free tier to get going fast, because early on your time costs more than the money. Tail sampling, manual spans everywhere or very detailed dashboards can wait until you know what you actually need to look at.
