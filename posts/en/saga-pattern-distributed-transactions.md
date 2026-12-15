---
title: 'Saga pattern: transactions across services'
date: 2026-11-25
---
When orders, stock and payments live in one database, placing an order is a single transaction: if anything fails, everything rolls back. Split them into services with their own databases, add an external payment provider, and that `BEGIN ... COMMIT` no longer works. These are my notes on the saga pattern, the usual answer to this problem, and the parts of it that are hard.

---

## Why one transaction is not enough

Each database commits its own part, but nothing makes all three commit together. The payment provider is even worse: calling Stripe or a payment gateway is an HTTP call to someone else's system, with no transaction to join. If stock is reserved and the charge fails, something has to give the stock back, and that something is your code.

The classic way to make several databases commit together is two-phase commit (2PC, or XA). A coordinator asks every participant to prepare (write to disk, hold locks, promise it can commit), and only sends commit when all of them say yes. It sounds reasonable, but between services it is rarely used:

- If the coordinator dies after the participants have prepared, those transactions hang and keep their locks until the coordinator comes back.
- The flow only works when everyone is up at the same time. Three services at 99.9% each give the whole flow about 99.7%.
- Locks are held across several network round trips, so hot rows like the stock of a best-selling product become a bottleneck.
- Most of what you call doesn't support it. Stripe, an email API, Redis or a Kafka consumer have no "prepare" phase.

So instead of trying to commit atomically across services, I accept eventual consistency, as long as there is a clear way back when a step fails.

## What a saga is

A saga is a sequence of local transactions T1, T2, ..., Tn. Each step commits in its own service and triggers the next one. If Tk fails, the saga runs the compensations Ck-1, ..., C1 in reverse order.

A compensation is not a rollback. The original step has committed, other requests may already have seen its result, so the compensation is a business action that undoes it:

| Step              | Compensation                   | What the user sees             |
| ----------------- | ------------------------------ | ------------------------------ |
| Create order      | Move the order to `cancelled`  | A cancelled order              |
| Reserve stock     | Release the stock              | Almost nothing                 |
| Authorize payment | Void the authorization         | A hold that disappears         |
| Capture payment   | Refund                         | A charge, then a refund        |
| Send confirmation | Send an apology email          | Both emails                    |

The last row shows that some things can't be undone; you can only do something else to make up for them. That is why the order of the steps matters a lot, more on that below.

## Example: placing an order

The steps: create the order (status `pending_payment`), reserve stock, authorize the payment, capture, create the shipment. When the card is declined at the authorize step, the saga runs like this:

```text
T1 create order     ok    status pending_payment
T2 reserve stock    ok
T3 authorize        FAIL  card declined
C2 release stock    ok    compensations run in reverse
C1 cancel order     ok    status cancelled
```

Capture is the point of no return, often called the pivot. Before the pivot, any failure can be compensated. After it, there is no going back: creating the shipment comes after capture, so if the carrier API fails, you retry and alert whoever is on call, you don't refund the customer.

## Choreography and orchestration

There are two ways to coordinate a saga.

**Choreography:** nobody sits in the middle. Each service listens to events, does its part and publishes the next event. The order service publishes `order.placed`, inventory reserves stock and publishes `stock.reserved`, payments charges the card, and on failure publishes `payment.failed` so inventory releases the stock, and so on. Each arrow is an outbox plus an idempotent consumer, as in [Kafka retry patterns](/posts/kafka-retry-patterns), so no new infrastructure is needed. The price is that the flow is spread across services. To find out where order 42 is stuck you read the logs of four services, and services start depending on each other's events.

**Orchestration:** one component (often inside the order service) keeps the state of each saga in its database, sends commands to each service and handles their replies. The whole flow lives in one place, so defining a saga comes down to a list of steps:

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

The most important part of the orchestrator is updating the saga state and writing the next command to the outbox in the same transaction. That way a restart or a deploy never loses track of a saga, and no command is sent for a state that wasn't saved. Add a job that scans for sagas past their `deadline` to handle timeouts, because a reply may never arrive.

|                      | Choreography                     | Orchestration                        |
| -------------------- | -------------------------------- | ------------------------------------ |
| Where the flow lives | Spread across event handlers     | One definition and one table         |
| Coupling             | Services know each other's events | Services only know their commands   |
| Where is a saga now  | Needs distributed tracing        | Query the `sagas` table              |
| Timeouts             | Nobody owns them                 | A job that scans deadlines           |
| Adding a step        | Changes in several services      | One more entry in the step list      |
| Good for             | 2-3 steps, simple flows          | Long flows, money, many failure paths |

I usually use choreography for fan-out reactions that never need undoing (loyalty points, emails, analytics), and switch to orchestration as soon as a compensation involves money.

## Compensations must succeed

When a normal step fails, you can still compensate. When a compensation fails, there is nowhere left to go, so compensations need stricter rules:

- **Idempotent.** They will be delivered twice and resent after timeouts. Undoing something already undone counts as success.
- **Safe when the original step never happened.** After a timeout, the saga doesn't know whether the step ran. Releasing stock that was never reserved must still return success.
- **Retried until they succeed.** A compensation shouldn't have business errors; transient errors just get retried.
- **A way out for humans.** A refund declined because the card was closed is not something code can fix. I would move the saga to a state like `needs_attention`, alert on it, and build an admin screen to resend the command or mark it as handled manually.

## Sagas have no isolation

A saga gives you the A, C and D of ACID, but not the I. Each step commits right away, so other requests see half-finished state: another customer sees "only 1 left" because of a reservation that is about to be released, a report counts an order that is about to be cancelled. A few ways to deal with it:

- **Semantic lock.** The `pending_payment` status is an application-level lock. While an order has that status, the cancel API returns `409`, reports skip it, and the UI shows "processing". Only the saga may change the status.
- **Add and subtract, don't overwrite.** A compensation that restores a saved value wipes out any change made in between:

```ts
// restores a snapshot: wipes out a restock that happened in between
await db.query('UPDATE products SET stock = $2 WHERE id = $1', [id, stockBefore])

// commutative: correct no matter what happened in between
await db.query('UPDATE products SET stock = stock + $2 WHERE id = $1', [id, qty])
```

- **Check again before the pivot.** The payment service only captures if the authorization is still valid and the amount matches, instead of trusting data the saga read several steps earlier.

## Order of the steps

The order decides how much has to be undone when something fails:

- Cheap, reversible steps go first. Check stock before touching money, so most failures only need a stock release.
- Split authorize and capture. An authorization only holds the money, and voiding it means the customer never sees a charge. With Stripe that is a PaymentIntent with `capture_method: 'manual'`. Authorizations usually expire after about 7 days, which is also how long the saga can run before the pivot.
- The irreversible step (capture) goes late, after every step that can fail for business reasons.
- Anything the customer sees, like the "order confirmed" email, is sent after the saga completes, not when the order is created.

## Temporal and workflow engines

Writing your own orchestrator on Postgres and Kafka is not that hard for one or two sagas, but timers, retries and a monitoring screen are all on you. Workflow engines come with those:

- **Temporal:** you write the saga as normal TypeScript code, push the matching compensation onto a list after each activity, and run the list in reverse in `catch` when something fails. The engine records every step and replays the function after a crash.
- **AWS Step Functions:** state machines declared with `Retry` and `Catch`, fully managed but tied to AWS.
- **Camunda:** BPMN models, a good fit for processes with human approval steps.

In my view they are worth it when you have many kinds of sagas, flows that last for days, or lots of timers. For one or two sagas, a hand-written state machine on the infrastructure you already have is enough, and if the steps already have clear `execute`/`compensate` boundaries, moving to an engine later doesn't take much work.

## When you don't need a saga

I only reach for a saga when the data really lives in several services. If orders, stock and payments still share one database (a modular monolith, say), just use a transaction: you get isolation, and it is far simpler than anything in this post. The call to the payment provider still sits outside the transaction, but that is a matter of [idempotency](/posts/idempotency-payments-orders-bookings), not a saga.

If no step ever needs undoing, for example "order paid, so add loyalty points and send the invoice", events with idempotent consumers are enough. And if two services always have to change together, they probably should be one service.

## How I would choose

- **One database:** a transaction, no saga.
- **A few services, short flow, no money involved:** choreography with an outbox and idempotent consumers.
- **A flow with payments or many failure paths:** orchestration, with the state stored in your own database.
- **Many sagas, long-running flows, lots of timers:** consider Temporal or another workflow engine.

Whichever you pick, the most work goes into the compensations: making them idempotent, retryable, and handled by a person when they can't finish on their own.
