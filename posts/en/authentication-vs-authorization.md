---
title: Authentication vs Authorization
date: 2023-09-15
---
Authentication and authorization sound alike and usually show up together, but they answer two different questions: **who are you?** and **what are you allowed to do?** These are my notes from a back-end course on Coursera, rewritten in my own words.

---

## Why APIs need both

An API gives third-party clients access to your backend data. If it is not secured properly, anyone can read sensitive information or tamper with the data. And even when a client is allowed in, you still need to control who can do what. That is the job of authentication and authorization.

## Authentication: who are you?

Authentication is the process of verifying a user's credentials.

The most familiar example is logging into a website with a username and password. When they match, the website recognizes you and sets a few cookies in your browser. On every following page, the browser sends those cookies in the HTTP request headers. The server matches them against its session data, so it does not ask for your credentials again until you log out.

APIs usually use **token-based authentication**, which works in two steps:

1. The client identifies itself with a username and password, and the API server returns a **bearer token**.
2. The client sends that token with every API call. The server verifies the token before deciding whether to let the request through.

```text
Step 1: getting an access token

Client                                  API server
  | --- POST /login (username, password) --> |
  |                                          | verify credentials
  | <------------ 200 { token } ------------ |

Step 2: an authenticated API call

  | --- GET /orders ----------------------> |
  |     Authorization: Bearer <token>       | verify token
  | <------------ 200 data ---------------- |
```

If the credentials or the token are invalid, the server responds with **`401 Unauthorized`**. Despite its name, this status code means *not authenticated*: the server does not know who you are.

Think of your first day at a new office. You hand over your papers and documents, and you receive an employee card. From then on, the card alone is enough to get into the building. That card is your token.

## Authorization: what are you allowed to do?

Even with an employee card, you cannot walk into every room in the office. Some areas are only open to people who have been given that privilege. Authorization works the same way:

> Authentication lets you in, authorization lets you act.

Authorization happens **after** authentication. It checks whether the user has the right privileges to perform a specific task.

On the server, this is typically done by assigning users to one or more groups (or roles). After verifying the token, the code checks whether the user belongs to a group that may perform the action. If not, the server responds with **`403 Forbidden`**: it knows who you are, but you are not allowed to do this.

Here is what that looks like as Express middleware in TypeScript:

```ts
// Authentication: who is calling?
const authenticate: RequestHandler = (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '')
  const user = token && verifyToken(token)
  if (!user) return res.status(401).json({ message: 'Unauthorized' })
  req.user = user
  next()
}

// Authorization: may this user do it?
const requireGroup = (group: string): RequestHandler => (req, res, next) => {
  if (!req.user.groups.includes(group)) {
    return res.status(403).json({ message: 'Forbidden' })
  }
  next()
}

app.delete('/menu-items/:id', authenticate, requireGroup('Manager'), deleteMenuItem)
```

## Summary

|                 | Authentication                  | Authorization                    |
| --------------- | ------------------------------- | -------------------------------- |
| Question        | Who are you?                    | What are you allowed to do?      |
| When            | First                           | After authentication             |
| Based on        | Credentials, tokens             | Groups, roles, permissions       |
| On failure      | `401 Unauthorized`              | `403 Forbidden`                  |
| Office analogy  | Getting into the building       | Opening a specific room          |
