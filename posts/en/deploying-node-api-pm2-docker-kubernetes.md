---
title: 'Deploying a Node.js API: PM2, Docker or Kubernetes?'
date: 2024-08-13
---
Once a Node.js API is written, there are quite a few ways to get it into production: run it with PM2 on a VPS, package it with Docker, or go all the way to Kubernetes. Each has its good parts and its price. These are my notes on how I look at the three options, plus a few things to watch for to avoid the usual deploy mistakes.

---

## Do these two things first

Whatever runs your app, it will be stopped and restarted a lot: every deploy, every scale event, every server restart. So two things belong in the code before we even talk about tools.

**Graceful shutdown.** On `SIGTERM`, the app should not exit right away. It should stop accepting new requests, let the in-flight ones finish, close the Postgres and Redis connections, and only then exit. Skip this and every deploy cuts a few requests in half, and with bad luck one of them is a payment.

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

**Two separate health checks.** `/healthz` (liveness) only answers "is the process alive". `/readyz` (readiness) is the one that checks Postgres and Redis. If the database goes down and liveness checks the database, every instance gets restarted over and over, and restarting the app does nothing for the database. A failing readiness check just takes the instance out of traffic until the database is back.

## PM2 on a VPS

This is the fastest way: install Node and PM2, put nginx in front as a reverse proxy, done. The PM2 config fits in one file:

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

Deploy with `pm2 reload api`, not `restart`. `reload` replaces the processes one at a time, so the app never stops serving. Two things people forget: run `pm2 startup` and `pm2 save` so the app comes back after a reboot, and install `pm2-logrotate`, because by default PM2 logs keep growing until the disk is full.

**Pros:** simple and cheap, a VPS for a few dollars a month is enough. When something breaks, you SSH in and read the logs.

**Cons:**

- The environment is built by hand, so it is hard to reproduce. The server runs one Node version, your laptop another, and when you set up a second server you have to remember what you installed on the first.
- Cluster mode runs several processes, each with its own memory. Sessions, caches or rate limits kept in memory are not shared between them, so they all have to move to Redis.
- Running on several servers means handling the load balancer, deploys and rollbacks yourself.

**Good for:** side projects, MVPs, small teams, one or two servers, moderate traffic.

## Docker

Docker packages the app and its runtime into an image: build once, run the same everywhere. The part that matters most is the Dockerfile. I usually go multi-stage so the final image only has the built code and production dependencies:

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

Common Docker mistakes:

- **`CMD ["npm", "start"]`**: npm does not reliably pass `SIGTERM` down to the Node process, so the graceful shutdown above never runs and the container is killed after 10 seconds. Call `node` directly.
- **Running as root**: the `node` image already has a `node` user, just add `USER node`.
- **No `.dockerignore`**: `node_modules`, `.git` and `.env` end up in the image. A heavy image is bad enough; leaked secrets are worse.
- **Deploying the `latest` tag**: when you need to roll back, you find out nobody knows which version is running. Tag images with the git commit.

For local development, Docker Compose is very handy: one `docker compose up` gives you the API, Postgres and Redis. Running production on a single server with Compose is perfectly fine too while the system is small.

**Pros:** the same environment from laptop to production, and a rollback is just running the previous image. If you later move to Kubernetes or a container service (ECS, Cloud Run, Fly.io...), the image comes with you.

**Cons:** one more tool to learn, and image builds take longer. A single server with Compose still has no autoscaling and no failover when the machine dies.

## Kubernetes

Kubernetes handles what the other two leave to you: rolling updates, restarting broken containers, scaling with load (HPA), managing config and secrets. For an API, the important part of the Deployment is the probes and resources:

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

Without `resources`, the scheduler can't place pods sensibly and the HPA has nothing to scale on.

The two pieces of advice I find most valuable with Kubernetes:

- **Keep Postgres outside the cluster** and use a managed service such as RDS or Cloud SQL. Backups, failover and version upgrades are hard, and running stateful workloads in Kubernetes takes a lot of operational experience.
- **Don't run migrations at app startup.** With 5 pods, 5 pods run the migration at the same time. Move migrations to a Job or a CI step that runs before the deploy.

**Pros:** scaling and self-healing are close to automatic, zero-downtime deploys are the default, and many services stay manageable.

**Cons:** steep learning curve, lots of YAML, and real money for the control plane and nodes. Most of all, it needs people who understand it. For a small team, the time spent fighting the cluster can easily exceed the time spent on the product.

## Quick comparison

|                   | PM2 + VPS                | Docker (Compose)      | Kubernetes        |
| ----------------- | ------------------------ | --------------------- | ----------------- |
| Setup time        | A few hours              | Half a day to a day   | Days or more      |
| Cost              | Lowest                   | Low                   | Clearly higher    |
| Same environment  | Poor                     | Good                  | Good              |
| Scaling           | Manual, by CPU cores     | Manual                | Automatic         |
| Zero downtime     | `pm2 reload`             | Do it yourself        | Built in          |
| Ops skills needed | Few                      | Some                  | A lot             |

## How I would choose

- **Just starting, one server:** Docker Compose if you already know Docker, otherwise PM2 is perfectly fine. A single VPS serves more users than people expect.
- **A few services, need consistent environments:** Docker, on a managed container service so you don't run servers yourself.
- **Many services, spiky traffic, and someone to run it:** Kubernetes, ideally a managed one (EKS, GKE...).
- **The company already has a cluster and a platform team:** use it, don't build your own.

I wouldn't pick Kubernetes just to be ready for scale someday. An app that does the two things at the top of this post (graceful shutdown, health checks) and ships as a Docker image can move to Kubernetes later without much effort.
