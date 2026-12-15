---
title: 'Kafka: when to use it and how to retry failed messages'
date: 2025-11-12
---
Kafka runs smoothly when everything goes right. The hard part is when something fails: an external service times out, one broken message jams a whole partition, or the same event gets processed twice. These are my notes on when Kafka is worth using, and the main ideas behind designing retries for consumers.

---

## What Kafka is good for

At its core, Kafka is a log. Messages are written to a topic, split across partitions, and stay there after being read until retention runs out. Many consumer groups can read the same topic independently, each with its own offsets. Messages with the same key always land in the same partition, so order is kept per key. Those properties make Kafka a good fit for cases like:

- **One event, many parties who care.** When an order is placed, inventory reserves stock, the email service sends a confirmation, analytics records it, and the loyalty system adds points. Each one is its own consumer group. Adding a fraud check later means adding one more group, not changing the order service.
- **Payment events.** `payment.succeeded`, `payment.failed` and `payment.refunded` use `orderId` as the key, so the events of one order always arrive in order. The topic doubles as history: a new service can read from the beginning to build its own data, and a reconciliation job can compare it against the payment provider's reports.
- **Activity tracking, audit logs.** Page views, searches, add-to-cart, admin actions. High volume, append-only, read by many systems (ClickHouse, S3, a fraud model).
- **CDC.** Debezium reads PostgreSQL changes into Kafka, and consumers update a search index, clear Redis cache or feed a data warehouse without touching the code that writes the data.

## When not to use it

- **A simple job queue.** Sending a welcome email or resizing an image doesn't need a whole cluster. BullMQ on Redis has attempts, backoff and delayed jobs built in. A `jobs` table in PostgreSQL with `FOR UPDATE SKIP LOCKED` also goes a long way.
- **Request/response.** If the caller needs an answer right away, use HTTP or gRPC.
- **Low volume.** A few hundred events a day isn't worth running brokers, partitions and lag monitoring.
- **Per-message delay, priority or scheduling.** Kafka doesn't have them, and the retry topics below are really a workaround. BullMQ and RabbitMQ have these built in.
- **Nobody to run it.** Kafka needs monitoring for lag, disks and replicas. Managed offerings (Confluent Cloud, MSK) take most of that on, but they aren't cheap.

A quick comparison with the two usual alternatives:

|                 | Kafka                           | RabbitMQ                        | BullMQ (Redis)                 |
| --------------- | ------------------------------- | ------------------------------- | ------------------------------ |
| Model           | Log, messages stay after reads  | Broker, messages gone after ack | Job queue stored in Redis      |
| Replay          | Yes, reset offsets              | No (except RabbitMQ Streams)    | No                             |
| Fan-out         | Many consumer groups            | Exchange copies to many queues  | Not natural                    |
| Retry and delay | Build it (retry topics, DLQ)    | Dead letter exchange, TTL       | Built in                       |
| Operations      | Heavy, or managed and paid      | Moderate                        | Light if you already run Redis |
| Good for        | Event streaming, CDC, audit     | Task routing                    | Background jobs in a Node app  |

## Which errors to retry

Consumers fail for two very different kinds of reasons, so you need to tell them apart before retrying:

| Retryable (may work next time)      | Non-retryable (fails every time)       |
| ----------------------------------- | -------------------------------------- |
| Timeout, connection reset           | Invalid JSON, schema mismatch          |
| HTTP 429, 502, 503 from a provider  | Missing required field, unknown id     |
| Deadlock, database failover         | HTTP 400, 422 from a provider          |

Business outcomes like "out of stock" or "card declined" are not errors. They are normal results: update the order status, publish an event, don't retry.

A message in the non-retryable group is called a poison message. Without a limit on attempts it gets retried forever, and depending on how you retry, it can hold up every message behind it.

## In-place retries block the partition

The simplest approach is to retry inside the handler with exponential backoff, a few times, then give up. It keeps order and handles short-lived errors like a deadlock or a single 502 well. The problem is that the whole partition stands still while you wait. If the email provider is down for 10 minutes and the consumer keeps retrying in place for 10 minutes, every other order on that partition waits too, and consumer lag shoots up.

One more thing: kafkajs sends heartbeats from the consume loop. If a message takes longer than `sessionTimeout` (30 seconds by default), the consumer is kicked out of the group, its partitions move to another consumer, and the message is processed again. If you wait for long, call `heartbeat()` between attempts.

I usually cap in-place retries at a few seconds in total. Anything longer, the message gets moved out of the partition.

## Retry topics and a DLQ

Kafka has no per-message delay, so the common pattern is a chain of retry topics, each with a fixed delay, ending in a dead letter topic (DLQ):

```text
orders ──► orders.retry.5s ──► orders.retry.1m ──► orders.retry.10m ──► orders.dlq
```

On failure, the consumer copies the message to the next topic and puts the attempt count, the original topic, the error and the time it may be processed again into headers. Non-retryable errors skip the steps and go straight to the DLQ:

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

The main consumer turns off auto-commit and only commits once the message has been handled or successfully handed off:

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

The consumer for the retry topics does the same, with one extra step: if `x-retry-at` hasn't arrived yet, it pauses that partition (in kafkajs, `p.pause()` returns a resume function you call from a `setTimeout`) and throws so the message is delivered again later. Every message in a retry topic has the same delay, so if the first one isn't due yet, the ones after it aren't either, and pausing the whole partition is fine.

Two things worth doing from the start:

- **One retry chain per consumer group**, for example `inventory.orders.retry.1m` and `email.orders.retry.1m`. If they share one, a message that only failed for email gets processed again by inventory.
- **Long retention and an alert on the DLQ.** A DLQ nobody looks at is still data loss, just slower. Once the cause is fixed, redrive the messages from the DLQ back to the original topic, keeping the message id.

## Non-blocking retries break ordering

Retry topics keep the partition moving, but the price is that the failed key loses its order:

```text
key = order 42:  [order.placed]  [order.cancelled]

t0  order.placed     fails (DB timeout) ──► orders.retry.5s
t1  order.cancelled  succeeds: releases stock that was never reserved
t6  order.placed     retried, succeeds: reserves stock for a cancelled order
```

There are three ways to deal with it:

- **Write handlers that don't depend on order.** Check the current state instead of trusting event order, for example only reserve stock while the order is still `placed`. The late retry at `t6` then does nothing. I think this is the first option to reach for.
- **Park the key.** While a key is in the retry chain, its later messages also go straight to the retry topic until the earlier one succeeds. It works, but it is a fair amount of code to maintain.
- **Keep retries blocking** for flows that must stay in order and rarely fail, with a cap on attempts and a DLQ at the end, and accept the lag during an incident.

## Consumers must be idempotent

Kafka does have exactly-once, but only for pipelines that read from one topic and write to another. Once a consumer writes to PostgreSQL, calls a payment gateway or sends an email, that guarantee no longer covers it. In practice almost every backend consumer runs at-least-once: process first, commit after. A crash between those two steps, a rebalance, a producer retry or a DLQ redrive can all make a message get processed more than once.

So handlers have to tolerate duplicates. A simple way: the producer puts a stable id in the `x-message-id` header, and the consumer inserts that id into a `processed_messages` table with a unique key on `(consumer_group, message_id)`, in the same transaction as the business change. If the insert adds no row, the message was already handled: roll back and skip it. I go into choosing keys and storing results in more detail in the [post on idempotency](/posts/idempotency-payments-orders-bookings).

The opposite direction matters too: don't commit before the work is done. Forgetting `await` inside `eachMessage`, or pushing messages into an in-memory queue to handle later, ends the same way: the offset is committed, the process crashes, the message is gone.

## Outbox so events don't get lost

On the producer side, a very common mistake is writing to the database and then sending to Kafka. The two are not atomic, so if the process dies in between, the order exists and the event doesn't. The outbox pattern fixes this by writing the event to a table in the same transaction as the order:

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

A separate relay reads rows with `published_at IS NULL` in order, sends them to Kafka with the row id as `x-message-id`, then marks them as published. If the relay crashes after sending but before marking, that batch is sent again, one more reason consumers must be idempotent. Run a single relay instance to keep ordering, and clean up published rows on a schedule. At higher volume you can replace polling with Debezium reading the WAL.

For the producer itself, turn on `idempotent: true`, keep `acks` at all (the default of `send()` in kafkajs) and set `min.insync.replicas=2` on the topic. Note that an idempotent producer only removes duplicates from its own retries; it does nothing if your code calls `send()` twice.

## How I would choose

- **Just need background jobs in a Node.js app:** BullMQ, or a `jobs` table in PostgreSQL if you don't have Redis yet. No need for Kafka.
- **Flexible task routing, moderate volume:** RabbitMQ.
- **One event with many readers, replay, CDC or high volume:** Kafka, preferably managed if the team has nobody to run it.

If I'm already on Kafka, I set these up from day one: manual commits after processing, idempotent consumers, error classification, a few seconds of in-place retry before moving to retry topics, a DLQ with an alert, and an outbox on the producer side. They are cheap to add at the start and much more painful to add after a production incident.
