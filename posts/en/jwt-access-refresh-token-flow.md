---
title: 'JWT: access token only, or add a refresh token?'
date: 2024-05-22
---
In my [note on JWT](/posts/json-web-token) I only listed how access tokens and refresh tokens differ. This post is about two designs you often see when building JWT login: one long-lived access token with a blacklist in Redis, or a short-lived access token paired with a refresh token stored in the database. Each has its own price, and at the end is the one I usually pick.

---

## Why a JWT is hard to revoke

A JWT is signed, not encrypted. The server checks a token by recomputing the signature and looking at `exp`, without asking the database. That is the strength of JWT, and also the reason it is hard to revoke: the server keeps nothing about the tokens it issued, so there is nothing to delete when a user logs out or a token leaks.

The two designs below are two ways around that.

## Design A: access token only, revoked through a Redis blacklist

Login returns a long-lived JWT, say 7 days. To revoke one early, the server writes its `jti` (the per-token id) to Redis, and every request asks Redis after verifying the signature.

```text
Client                     API                              Redis
  | -- login ------------> | sign JWT, exp = 7 days, jti = abc |
  | -- GET /orders ------> | verify signature                 |
  |                        | -- MGET bl:abc ... ------------> | (nil)
  | -- logout -----------> | -- SET bl:abc EX <remaining> --> |
  | -- GET /orders (old) > | signature still valid            |
  |                        | -- MGET bl:abc ... ------------> | "1" -> 401
```

A blacklist key only has to live as long as the token is still usable, which is `exp - now`. After that `jwt.verify` rejects the token on its own and Redis drops the key.

For "log out of all devices", blacklisting each `jti` doesn't work, because the server doesn't know which tokens it issued. The simpler way is to store one timestamp per user and reject every token whose `iat` is older than it. Both checks fit in one Redis call:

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

**Pros:** easy to understand, little code, and revocation takes effect immediately.

**Cons:**

- Every request has to call Redis, so the JWT is no longer stateless. At that point you have a session store, just a roundabout one.
- Redis becomes a hard dependency of auth. When Redis is down you have to choose: return 503 for every request (the whole API is down), or skip the check (a logged-out token works again until it expires, up to 7 days).
- The token lives long, so if it leaks through a log or a lost device, it works for days. To keep users logged in the token has to live long, to limit damage it has to live short. One token can't do both.

**Good for:** internal tools, admin pages behind a VPN, places where nobody needs to stay logged in for a month and the TTL can be short.

## Design B: short access token and a refresh token in the database

This design splits the work between two tokens:

- **Access token:** a JWT that lives about 15 minutes and is verified with no I/O. Normal requests never touch Redis or the database.
- **Refresh token:** a random string (it doesn't need to be a JWT) that lives about 30 days and is only used at `POST /auth/refresh`. The server stores its SHA-256 hash in the database, so revoking it is just updating a row.

```text
Client                         API                          Postgres
  | -- login --------------->  | -- INSERT RT1 -------------> |
  | <-- AT1 + cookie rt=RT1 -  |                              |
  | -- GET /orders (AT1) --->  | verify signature, no I/O     |
  |          ... 15 minutes later, AT1 expires ...            |
  | -- GET /orders (AT1) --->  | 401                          |
  | -- POST /auth/refresh -->  | -- rotate RT1 -> RT2 ------> |
  | <-- AT2 + cookie rt=RT2 -  |                              |
```

A refresh token is 32 random bytes, so it doesn't need bcrypt like a password does. SHA-256 is enough and still lets you find the row through a unique index. Just don't store the raw token, because a leaked database dump would then hand over every live session.

### Rotation and reuse detection

On every refresh, the server revokes the old token and issues a new one in the same "family" (one family is one login). The benefit is that a stolen token can be detected: if a token that **has already been rotated** shows up again, two parties hold a copy. The server can't tell which one is the real user, so it revokes the whole family and both have to log in again.

The core is a transaction with `SELECT ... FOR UPDATE`, so two concurrent refreshes with the same token run one after the other:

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

There is one legitimate case that looks exactly like reuse: a user with two tabs open, both refreshing at once. Both send RT1, the first tab rotates it, the second sends a token that was just rotated. Left alone, the user gets logged out just for having two tabs. I handle it on both sides: the client merges concurrent refreshes into a single request (single-flight), and the server allows a short grace window, around 10 seconds, during which a just-rotated token can still get a new access token but no new refresh token.

The refresh token should live in a cookie with these options, so JavaScript can't read it and it is only sent to one endpoint:

```ts
res.cookie('rt', refreshToken, {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/auth/refresh', // never sent with normal API calls
  maxAge: 30 * 24 * 3600 * 1000
})
```

Refresh is also the right moment to re-check the user: a banned user no longer gets new access tokens.

**Pros:** normal requests stay stateless, sessions can be listed and revoked per device, and a stolen refresh token gets detected.

**Cons:** clearly more code (rotation, races between tabs, periodic cleanup of the table). Revoking a refresh token doesn't kill access tokens already issued, so after logout the old access token still works for up to 15 minutes.

**Good for:** most apps with real users, web and mobile alike.

## Design B plus a small denylist

When 15 minutes is too long, for example an account takeover or an admin banning a user, you can reuse the `tokens_valid_after` idea from Design A, with two differences. The key is only written when something goes wrong and only lives as long as the access token TTL, so the denylist stays tiny. And it is only checked on a few sensitive routes such as checkout, changing email or admin actions.

If Redis is down, those routes skip the check, and the worst case is the normal 15-minute window of Design B, not the whole API going down as in Design A.

## Where the client stores tokens

| Where           | XSS (foreign script running in the page)       | CSRF (another site sends requests as the user) |
| --------------- | ---------------------------------------------- | ---------------------------------------------- |
| `localStorage`  | Script reads the token and sends it elsewhere  | Not affected                                   |
| JS memory       | Can call the API while the page is open, hard to take the token away | Not affected             |
| HttpOnly cookie | Script can't read it                           | Cookie is sent automatically, needs SameSite   |

For a SPA, I keep the access token in memory and the refresh token in an HttpOnly cookie as above. After a page reload memory is empty, so the app calls `/auth/refresh` once on startup. I don't put the refresh token in `localStorage`, because a single XSS bug would then leak a 30-day credential instead of a 15-minute one. Mobile apps keep the refresh token in the Keychain or Keystore.

## Quick comparison

|                       | A: long JWT + blacklist     | B: short JWT + refresh in DB      | B + denylist              |
| --------------------- | --------------------------- | --------------------------------- | ------------------------- |
| I/O per request       | 1 Redis call                | None                              | Only on sensitive routes  |
| Revocation takes effect | Immediately               | Within 15 minutes                 | Immediately, where needed |
| Redis down            | API down or no revocation   | No effect                         | Back to the 15-min window |
| Leaked token          | Usable for days             | 15 minutes, refresh reuse caught  | Same as B                 |
| Per-device sessions   | Hard                        | One query                         | Same as B                 |
| Complexity            | Low                         | Medium                            | Medium, plus Redis        |

## How I would choose

- **An app with real users, web or mobile:** Design B. I think the extra code for rotation is worth it, since in return normal requests stay stateless and sessions can be managed per device.
- **Internal tools, admin behind a VPN:** Design A with a short TTL (around an hour) is enough, especially when Redis is already there.
- **Service-to-service calls:** no refresh token needed, short-lived tokens from OAuth client credentials are the simplest.
- **Need immediate revocation for a few specific cases:** add the denylist to Design B, and only on those routes.

Whichever design you pick, the token only answers "who are you". What the user is allowed to do is a separate check, which I wrote about in [Authentication vs Authorization](/posts/authentication-vs-authorization).
