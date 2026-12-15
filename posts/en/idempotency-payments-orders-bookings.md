---
title: 'Idempotency for payments, orders and bookings'
date: 2025-02-19
---
A customer taps pay, the app times out after 10 seconds while the server has in fact already charged the card, the app sends the request again and the customer is charged twice. Retries can't be avoided, so the server has to make a request sent twice take effect only once. These are my notes on how I handle idempotency and how it applies to three common cases: payments, orders and bookings.

---

## Where duplicate requests come from

An operation is idempotent when calling it once or many times leaves the server in the same state. By the HTTP spec, `GET`, `PUT` and `DELETE` are idempotent and `POST` is not. And payments, orders and bookings are all `POST`.

The problem is that the client can't tell two cases apart: the request never reached the server, or the request finished but the response got lost on the way back. Both just show up as a timeout, so all the client can do is send it again. Besides timeouts, duplicates also come from:

- Users clicking the button twice.
- Flaky mobile networks, where the HTTP library resends on its own, sometimes minutes later.
- Load balancers or proxies retrying when the upstream connection is reset.
- Kafka consumers running at-least-once, so the same message can be delivered again.

## Idempotency-Key

The most common approach, used by Stripe and Adyen among others: the client generates a UUID per user action (for example when the checkout screen opens) and sends it in an `Idempotency-Key` header. Every retry of that action reuses the same key. The key has to come from the client, because if the server generated a key per request, every retry would get a new key and nothing would be blocked.

The server stores the key in a table, scoped by `user_id`, along with a hash of the request (method, path, body) and a status. Claiming the key must be a single atomic statement:

```sql
-- Only one of several concurrent requests gets a row back
INSERT INTO idempotency_keys (user_id, key, request_hash, status)
VALUES ($1, $2, $3, 'in_progress')
ON CONFLICT (user_id, key) DO NOTHING
RETURNING key;
```

When two requests with the same key arrive together, only one gets a row. The other reads the existing row and falls into one of these cases:

| Case                           | What the server does                                    |
| ------------------------------ | ------------------------------------------------------- |
| New key                        | Claim it (`in_progress`), run the handler, store result |
| Same key, still `in_progress`  | Return `409` with `Retry-After`, client tries later     |
| Same key, `completed`          | Return the stored status and body, skip the handler     |
| Same key, different payload    | Return `422`, the client reused a key by mistake        |

Two details are easy to get wrong. First, only store the response once a change has been committed: a declined card is a real outcome and can be stored, but on a `500` the key should be deleted so the retry actually runs again. Store the `500` and every retry gets the same error back. Second, the process can die halfway and leave the key stuck in `in_progress`, so you need a lock timeout after which a later retry can take the key over.

## Store the result in the same transaction

This is the part I see go wrong most often. If the handler commits the order and only then updates the key table in a separate step, the process dying between the two steps is enough for a retry to create a second order:

```text
Separate writes:
  BEGIN; INSERT order; COMMIT          order exists
  -- process crash --
  UPDATE idempotency_keys ...          never runs
  retry: key not completed             second order

One transaction:
  BEGIN; INSERT order; UPDATE idempotency_keys ...; COMMIT
```

So the middleware only claims the key. Marking it `completed` and storing the response is done by the handler, inside the same transaction as the business write. A crash before `COMMIT` rolls back both, and the retry starts over. A crash after `COMMIT` means the retry gets the stored response.

This is also why I keep the keys in PostgreSQL rather than Redis. `SET NX PX` in Redis is fast and expires on its own, but it is not part of the database transaction, which brings back exactly the hole above. For very hot endpoints you can put Redis in front to reject duplicates early, but correctness still comes from the table in the database.

## Payments

Payments add a third party, the payment provider. The rule here: never call the provider twice without the same idempotency key on the provider side. The order I usually follow:

1. Insert a payment with status `pending` and commit. From here the payment has a fixed id.
2. Call the provider with a key derived from that id, such as `payment-<id>`. This call happens outside any transaction, because holding a transaction open while waiting several seconds on an HTTP call just ties up a connection and its locks.
3. Once there is an outcome, update the payment and the order and store the response in one transaction.

The hard case is a timeout in step 2: nobody knows whether the customer was charged. Leave the payment `pending` and return a `5xx` to the client. The retry finds that same payment and calls the provider with the same key. If the earlier charge went through, the provider returns that result instead of charging again (Stripe keeps keys for 24 hours). In other words, the key on your own API stops duplicate payments in your database, and the key you send to the provider is what stops the customer being charged twice.

Webhooks are at-least-once too: an event can arrive twice, arrive late, or arrive before the API has finished. I deduplicate on the provider's event id and only let a payment leave `pending` once:

```sql
-- Same transaction: record the event first, skip if it was already seen
INSERT INTO provider_events (event_id) VALUES ($1)
ON CONFLICT DO NOTHING;

-- Only a pending payment can move: a late "failed" never overwrites "succeeded"
UPDATE payments SET status = $3, updated_at = now()
WHERE id = $2 AND status = 'pending';
```

If the `INSERT` inserts nothing, the event was already handled, so skip it. The API, the webhook and the reconciliation job should all go through this same `UPDATE ... WHERE status = 'pending'`: whichever outcome arrives first is written, later ones change nothing.

If the client gives up and the webhook never arrives, the payment sits in `pending` forever. You need a periodic job that picks up payments stuck in `pending` and asks the provider, looking them up by the payment id sent in the metadata. This job only asks; it must never create a new charge.

## Orders

For orders, I like letting the domain carry the key itself: the client also sends a `clientOrderId` (it can be the same UUID as the header), and the `orders` table has `UNIQUE (user_id, client_order_id)`. That way, even after the row in the key table has expired and been cleaned up, the database still won't allow a second order.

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

The order of statements matters: insert the order first, decrement stock second. If you decrement first, the retry of an order that just bought the last item sees `stock = 0` and reports out of stock, even though the order exists. When the `INSERT` returns no row, read the existing order and return it without touching stock. When the `UPDATE` returns no row, it's out of stock: throw so the new order is rolled back too.

The usual trap is a `SELECT` to check whether the order exists, followed by an `INSERT`. Two concurrent requests both see "not there" and both insert. Only a unique constraint closes this race. Stock works the same way: `UPDATE ... WHERE stock >= $4` locks the product row, so two orders fighting over the last item can't both succeed, unlike reading the stock and writing it back.

## Bookings

Bookings are harder because the rule is that two bookings of the same room must not overlap in time. A unique constraint can't express that, but a PostgreSQL exclusion constraint can:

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

The `stay` column is a `tstzrange`, half-open by default (`[check-in, check-out)`), so a guest checking in exactly when the previous one checks out does not count as an overlap. When two people book the same room in the same second, the database rejects one of them with error `23P01`, and the API catches it and returns `409`.

Booking flows usually hold the room for about 10 minutes while the customer pays. The constraint's `WHERE` clause can't use `now()`, so an expired hold keeps blocking the range until something moves it to `expired`. I handle that in the same transaction, before inserting a new hold, by moving expired holds that overlap the requested range to `expired`, plus a periodic job that sweeps the rest.

Confirming is the last `UPDATE` above, a conditional state change, so it is idempotent on its own. If no row was updated, read the booking again: if it's already `confirmed`, this is a retry, so return `200` as before; if the hold has expired, return `410` so the customer can hold the room again.

## What I would do

- Any `POST` endpoint with money or stock behind it takes an `Idempotency-Key`. The key is created by the client once per action, scoped by user (otherwise one user could get another user's stored response), and kept for at least 24 hours.
- Keep the keys in the same database as the business data and mark them done in the same transaction. Use Redis only to reject duplicates early, if you really need it.
- Don't store `5xx` responses.
- Always add a constraint at the domain level: `UNIQUE`, `EXCLUDE`, a conditional `UPDATE`. Keys can expire and middleware can have bugs, but the constraint is always there.
- For payments, when the outcome is unknown, ask the provider. Don't charge again.

Kafka consumers get duplicate messages too, and the same idea applies: store the message id in a table in the same transaction as the change. For retries on the consumer side, see [Kafka retry patterns](/posts/kafka-retry-patterns).
