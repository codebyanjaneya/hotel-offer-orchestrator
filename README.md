# Hotel Offer Orchestrator

A hotel search API that queries two hotel suppliers in parallel through a **Temporal** workflow, deduplicates their offers by hotel name, keeps the cheapest offer per hotel, stores the full result in a **Redis** sorted set and filters it by price inside Redis.

Built for the Tripare.ai *Senior Software Engineer – Full Stack* technical assessment.

## Contents

- [Assignment requirements](#assignment-requirements)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Quick start](#quick-start-docker-compose)
- [API reference](#api-reference)
- [Business rules](#business-rules)
- [Temporal workflow and activities](#temporal-workflow-and-activities)
- [Redis storage and filtering](#redis-storage-and-filtering)
- [Failure handling](#failure-handling)
- [Testing](#testing)
- [Deployment](#deployment-on-a-docker-host)
- [Known limitations](#known-limitations-and-production-considerations)

## Assignment requirements

| Requirement | Implementation |
|---|---|
| `GET /api/hotels?city=delhi` runs a real Temporal workflow | `hotelOffersWorkflow`, started per request by the API and executed by a separate worker |
| Call Supplier A and Supplier B in parallel | Both activities are scheduled together with `Promise.allSettled` |
| Deduplicate by hotel name, keep the cheapest offer | Case- and whitespace-insensitive name match; the cheapest price wins with that supplier's commission |
| Include hotels offered by only one supplier | Yes |
| `minPrice` / `maxPrice` filtering inside Redis | The full list is saved as a sorted set (score = price) and filtered with `ZRANGE … BYSCORE` |
| Response `[{ name, price, supplier, commissionPct }]` | Exactly these four fields |
| Mock supplier endpoints with overlapping hotels | `GET /supplierA/hotels`, `GET /supplierB/hotels` with deterministic fixtures |
| Docker Compose, Postman collection | `docker-compose.yml`, `postman/hotel-offer-orchestrator.postman_collection.json` |
| Bonus: `/health`, logging and error handling | `/health` checks both suppliers, Redis and Temporal; structured JSON logs; typed failures and retry policies |

## Technology stack

| Component | Version |
|---|---|
| Node.js / TypeScript (strict) | 24.23.0 / 5.9.3 |
| Express | 5.3.0 |
| Temporal TypeScript SDK | 1.27.0 |
| Temporal server (CLI dev server) | `temporalio/temporal:1.10.1` |
| Redis / ioredis | 8.4.8 / 5.11.1 |
| Zod (validation), pino (logging) | 4.6.7 / 10.4.0 |
| Vitest, Temporal testing SDK, Newman | 5.1.2, 1.27.0, 6.2.3 |
| Docker Compose | v2 |

## Architecture

```mermaid
flowchart LR
    client["Client / Postman"] -->|"GET /api/hotels"| api

    subgraph compose["Docker Compose"]
        api["api<br/>Express :3000<br/>validation, mock suppliers, /health"]
        temporal[("temporal<br/>dev server, SQLite")]
        worker["worker<br/>hotelOffersWorkflow<br/>+ activities"]
        redis[("redis<br/>sorted sets")]
    end

    api -->|"start workflow, await result"| temporal
    temporal <-->|"task queue: hotel-offers"| worker
    worker -->|"fetchSupplierHotels (A and B, in parallel)"| api
    worker -->|"storeAndQuery: MULTI / ZADD / ZRANGE BYSCORE / EXEC"| redis
```

The API and the worker are built from the same image and run with different commands. The mock supplier endpoints are served by the API container, so the worker calls them over real HTTP.

### Request lifecycle

1. The API validates the query (`city`, optional `minPrice`, `maxPrice`, `simulateFailure`). Invalid input returns `400` and no workflow is started.
2. The API starts `hotelOffersWorkflow` with a unique workflow ID, `hotels-{city}-{uuid}`, and a 30 s execution timeout, then waits for the result.
3. The workflow schedules `fetchSupplierHotels` for Supplier A and Supplier B in the same workflow task, so they run in parallel. Each activity makes an HTTP request with a 3 s timeout and validates the response strictly.
4. The workflow merges the successful supplier lists: deduplicate by name, keep the cheapest offer per hotel.
5. The `storeAndQuery` activity atomically replaces the request's sorted set `hotels:{city}:{workflowId}` with the full merged list, sets a one-hour TTL and returns the members inside the price range.
6. The API returns `200` with the offers. If one supplier failed, it adds an `X-Partial-Results` header. Failures map to `502` or `503`; see [Failure handling](#failure-handling).

### Project structure

```
src/
  api/
    server.ts        API entry point: Redis client, Temporal client, workflow start, graceful shutdown
    app.ts           Express app: request IDs, routers, /health, JSON error handler
    hotels.ts        GET /api/hotels: query validation and outcome-to-HTTP mapping
    suppliers.ts     Mock supplier endpoints
  activities/
    suppliers.ts     Supplier HTTP client, strict validation, failure classification
    redis.ts         storeAndQuery: atomic Redis transaction
  workflows.ts       hotelOffersWorkflow (deterministic; no I/O)
  worker.ts          Temporal worker entry point
  merge.ts           Deduplication and cheapest-offer selection (pure)
  activity-options.ts  Timeouts, retry policies, failure types
  fixtures.ts        Deterministic supplier data
  config.ts, logger.ts, redis.ts, schemas.ts, types.ts
test/                Unit, workflow and direct-activity tests
test/integration/    Tests against the running Docker stack
postman/             Postman Collection v2.1
Dockerfile, docker-compose.yml, .env.example
```

## Quick start (Docker Compose)

### Prerequisites

- Docker Engine or Docker Desktop with Docker Compose v2.
- About 1 GB of free memory. Measured idle usage is about 350 MB, and the container limits add up to 1.4 GB.
- Node.js 24 and npm are needed **only** to run the tests and Newman locally.

### Run

```bash
git clone <repository-url> hotel-offer-orchestrator
cd hotel-offer-orchestrator
cp .env.example .env                 # optional; sets COMPOSE_PARALLEL_LIMIT=1 and API_PORT

docker compose build api             # one image, shared by the api and worker services
docker compose up -d --wait          # starts redis, temporal, api, worker; waits until healthy

curl "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=6000"
```

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| Temporal Web UI (workflow histories) | http://localhost:8233 (bound to localhost only) |

Stop the stack with `docker compose stop`. `docker compose down` removes the containers; add `-v` only if you also want to delete the Temporal history volume.

### Environment variables

Compose sets every variable the services need, so no `.env` file is required. `.env.example` documents the variables you can override:

| Variable | Default | Used by |
|---|---|---|
| `API_PORT` | `3000` | Host port that Compose publishes for the API |
| `LOG_LEVEL` | `info` | api, worker (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `COMPOSE_PARALLEL_LIMIT` | `1` (in `.env.example`) | Docker Compose: build and start one service at a time on small machines |
| `PORT` | `3000` | API listen port inside the container |
| `REDIS_URL` | `redis://redis:6379` | api, worker |
| `TEMPORAL_ADDRESS` | `temporal:7233` | api, worker |
| `TEMPORAL_NAMESPACE` / `TEMPORAL_TASK_QUEUE` | `default` / `hotel-offers` | api, worker |
| `SUPPLIER_A_URL` / `SUPPLIER_B_URL` | `http://api:3000/supplierA/hotels` / `…/supplierB/hotels` | worker (and `/health`) |

Configuration is validated at startup. An invalid value stops the process with an error naming the key, without printing the value. No secrets are required.

## API reference

### `GET /api/hotels`

| Parameter | Required | Rules |
|---|---|---|
| `city` | yes | Letters, single spaces or hyphens, at most 64 characters. Trimmed, whitespace collapsed and lower-cased (`" New  Delhi "` becomes `new delhi`). |
| `minPrice` | no | Plain non-negative number (`5000`, `5000.5`), at most 100000000 |
| `maxPrice` | no | Same as `minPrice`; must be `>= minPrice` |
| `simulateFailure` | no | `A`, `B` or `both`: makes that supplier fail **for this request only** (testing aid) |

Unknown, repeated or empty parameters, negative values, `NaN`, `Infinity` and exponent notation are rejected with `400`.

**Exact assignment example**

```bash
curl -i "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=6000"
```

```http
HTTP/1.1 200 OK                       (headers abbreviated)
Content-Type: application/json; charset=utf-8
x-request-id: 3f0c…

[{"name":"Holtin","price":5340,"supplier":"Supplier B","commissionPct":20},{"name":"Radison","price":5900,"supplier":"Supplier A","commissionPct":13}]
```

**More examples**

```bash
curl "http://localhost:3000/api/hotels?city=delhi"                         # 7 deduplicated hotels
curl "http://localhost:3000/api/hotels?city=mumbai"                        # 3 hotels
curl "http://localhost:3000/api/hotels?city=atlantis"                      # 200 []
curl -i "http://localhost:3000/api/hotels?city=delhi&simulateFailure=A"    # 200 + X-Partial-Results: Supplier A failed
curl -i "http://localhost:3000/api/hotels?city=delhi&simulateFailure=both" # 502
curl -i "http://localhost:3000/api/hotels?city=delhi&minPrice=6000&maxPrice=5000"  # 400
```

`GET /api/hotels?city=delhi` returns:

```json
[
  { "name": "Ibis",       "price": 3500,  "supplier": "Supplier B", "commissionPct": 6 },
  { "name": "Lemon Tree", "price": 4200,  "supplier": "Supplier A", "commissionPct": 8 },
  { "name": "Holtin",     "price": 5340,  "supplier": "Supplier B", "commissionPct": 20 },
  { "name": "Radison",    "price": 5900,  "supplier": "Supplier A", "commissionPct": 13 },
  { "name": "Taj Palace", "price": 7500,  "supplier": "Supplier A", "commissionPct": 12 },
  { "name": "The Oberoi", "price": 9500,  "supplier": "Supplier A", "commissionPct": 11 },
  { "name": "ITC Maurya", "price": 11000, "supplier": "Supplier B", "commissionPct": 16 }
]
```

Offers are sorted by price, then by name. Every response carries an `x-request-id` header. A well-formed incoming `x-request-id` is kept; otherwise a UUID is generated.

### Supplier endpoints (mocks)

`GET /supplierA/hotels?city=delhi` and `GET /supplierB/hotels?city=delhi` return the raw supplier rows:

```json
[{ "hotelId": "a1", "name": "Holtin", "price": 6000, "city": "delhi", "commissionPct": 10 }, …]
```

The data is fixed in `src/fixtures.ts`: 5 Delhi and 2 Mumbai hotels from Supplier A, and 6 Delhi and 2 Mumbai hotels from Supplier B. Four Delhi names and one Mumbai name are offered by both suppliers, including `"The Oberoi"` / `"  the  OBEROI "`, which exercises name normalisation. `?fail=1` returns `503` for that request only. There is no shared failure state.

### `GET /health`

Checks both supplier endpoints, Redis (`PING`) and Temporal (gRPC health) concurrently, each with a 2 s limit:

```json
{"status":"ok","suppliers":{"supplierA":{"ok":true,"latencyMs":9},"supplierB":{"ok":true,"latencyMs":10}},"redis":{"ok":true,"latencyMs":2},"temporal":{"ok":true,"latencyMs":3}}
```

It returns `200` when everything is healthy, and `503` with `"status":"degraded"` and an `error` on each failing check otherwise. `GET /health/live` is a dependency-free liveness check used by the Compose healthcheck.

## Business rules

**Deduplication.** Two offers are the same hotel when their names match after trimming, collapsing internal whitespace and lower-casing.

**Winner selection.**

1. The lower price wins.
2. On an equal price, Supplier A wins, so the result stays deterministic.
3. The winning offer keeps **its own supplier's** `commissionPct`. Commission never influences selection.
4. The returned name is the winner's name with whitespace collapsed and its original casing kept.

**Single-supplier hotels** are always included.

**Price filtering.** Both bounds are inclusive. A missing bound is open (`-inf` / `+inf`). `minPrice=0&maxPrice=0` is valid and returns `[]`.

| Hotel (Delhi) | Supplier A | Supplier B | Result |
|---|---|---|---|
| Holtin | 6000 (10%) | 5340 (20%) | Supplier B, 5340, 20% |
| Radison | 5900 (13%) | 6200 (18%) | Supplier A, 5900, 13% |
| Taj Palace | 7500 (12%) | 7500 (15%) | Supplier A (tie) |
| The Oberoi | 9500 (11%) | 9800 (14%), name `"  the  OBEROI "` | Supplier A, "The Oberoi" |

## Temporal workflow and activities

The workflow code is deterministic: all I/O happens in activities, and the workflow only orchestrates and merges.

| Item | Setting |
|---|---|
| Workflow | `hotelOffersWorkflow({ city, minPrice?, maxPrice?, simulateFailure? })` → `{ offers, failedSuppliers }` |
| Workflow ID / task queue | `hotels-{city}-{uuid}` (unique per request) / `hotel-offers` |
| Execution timeout | 30 s |
| `fetchSupplierHotels` | 5 s per attempt, 15 s total; 3 attempts with backoff 0.5 s → 1 s (max 2 s); HTTP timeout 3 s |
| `storeAndQuery` | 3 s per attempt, 10 s total; 3 attempts with backoff 0.2 s → 0.4 s (max 1 s) |
| Time budget | Suppliers ≤ 15 s (in parallel) + Redis ≤ 10 s = 25 s, inside the 30 s deadline |

**Supplier failure classification** (each is an `ApplicationFailure` type):

| Type | Cause | Retried |
|---|---|---|
| `SupplierTimeout` | No response within 3 s | yes |
| `SupplierNetworkError` | Connection or DNS failure | yes |
| `SupplierTransientHttpError` | HTTP 408, 429, 500, 502, 503, 504 | yes |
| `SupplierPermanentHttpError` | Any other non-2xx status | no |
| `SupplierInvalidResponse` | Malformed JSON, not an array, any invalid row, or a row for another city (the whole response is rejected) | no |

A supplier that succeeds with `[]` is a **success**, not a failure.

**Redis failure types:** `RedisUnavailable` (connection, timeout or aborted transaction) is retried. `RedisCommandError` (a command inside the transaction failed) and `RedisInvalidData` (a stored member is not a valid offer) are not retried.

**Logging.** All services write structured JSON lines (pino), each with a `service` field.

| Source | Logged fields |
|---|---|
| API, per request | `requestId`, method, path, status, `durationMs` |
| API, workflow start | `workflowId` |
| Supplier activities | `requestId` (= workflow ID), attempt, supplier, city, HTTP status, hotel count, duration, failure classification |
| Redis activity | Key, bounds, stored and returned counts, duration, failure classification |
| Workflow | Through the replay-safe `log`: supplier failures and a completion summary |

Temporal SDK logs are routed through the same logger.

## Redis storage and filtering

Each request writes its own key, `hotels:{city}:{workflowId}`, in **one atomic transaction**:

```
MULTI
DEL    hotels:delhi:hotels-delhi-<uuid>
ZADD   hotels:delhi:hotels-delhi-<uuid>  5340 '{"name":"Holtin","price":5340,"supplier":"Supplier B","commissionPct":20}'  …   (full list)
EXPIRE hotels:delhi:hotels-delhi-<uuid>  3600
ZRANGE hotels:delhi:hotels-delhi-<uuid>  <minPrice|-inf> <maxPrice|+inf> BYSCORE
EXEC
```

- **Full list stored:** the complete deduplicated list is stored with the price as the score. Filtering happens **only** in Redis (`ZRANGE … BYSCORE`).
- **Isolation:** request-scoped keys keep concurrent searches and partial results from mixing.
- **Idempotent retries:** `DEL` + `ZADD` makes a retried activity write the same content.
- **Result checks:** each command's result in the `EXEC` reply is checked, and the returned members are parsed and validated.
- **Empty list:** no `ZADD` is sent and `[]` is returned.
- **Equal prices:** Redis orders equal-score members by their bytes, so the activity re-sorts the filtered members by price and then name.
- **Retention:** keys expire after one hour. Redis runs without persistence, because the data is request-scoped.

## Failure handling

| Situation | HTTP response |
|---|---|
| Success | `200` with the offers (`[]` when nothing matches) |
| One supplier failed after its retries | `200` with the other supplier's offers and `X-Partial-Results: Supplier A failed` (or `Supplier B failed`) |
| One supplier failed, the other returned `[]` | `200 []` with `X-Partial-Results` |
| Both suppliers failed | `502 {"error":"All suppliers failed"}` |
| Invalid query | `400 {"error":"Invalid query parameters","details":[{"path":"minPrice","message":"…"}]}` |
| Workflow timed out (30 s) | `503 {"error":"Hotel search timed out"}` |
| Redis unavailable, workflow cancelled, or Temporal unreachable (5 s start deadline) | `503 {"error":"Hotel search is temporarily unavailable"}` |

"All suppliers failed" means both supplier activities **failed**. Both suppliers returning `[]` is a normal `200 []`. Error responses never include stack traces or internal details; those go to the logs with the request ID.

## Testing

```bash
npm ci
npm run typecheck
npm test                     # unit, direct-activity and workflow tests (no Docker needed)
docker compose up -d --wait
npm run test:integration     # against the running stack (API on :3000, Redis on 127.0.0.1:6379)
npm run test:postman         # Newman: runs the Postman collection against http://localhost:3000
```

| Suite | Count | What is real |
|---|---|---|
| `npm test` | 127 tests, 8 files | Merge rules, validation, config, health, HTTP mapping (search mocked); supplier HTTP client against local test servers; `storeAndQuery` against a stub client; **the real workflow on a local Temporal test server with mocked activities** (parallel scheduling, retries, partial and total failure, timeout, cancellation) |
| `npm run test:integration` | 26 tests, 2 files | `storeAndQuery` against real Redis (scores, TTL, inclusive filtering, isolation, idempotency); the full API → Temporal → worker → suppliers → Redis path |
| `npm run test:postman` | 19 requests, 148 assertions | The Postman collection, end to end |

The first `npm test` run downloads the Temporal dev-server binary used by the workflow tests, so it needs internet access. Override targets with `API_URL` and `REDIS_URL` for the integration tests.

### Postman

1. In Postman, choose **Import** and select `postman/hotel-offer-orchestrator.postman_collection.json`.
2. The `baseUrl` collection variable defaults to `http://localhost:3000`. Change it to test another host.
3. Run the whole collection with the Collection Runner.

The folders are: core assignment, price filtering, supplier APIs, failure handling, validation and health. A collection-level test script checks every hotel-search response for:

- exact fields;
- unique normalised names;
- price order;
- prices inside the requested range;
- the `x-request-id` header;
- no stack traces.

Each request also asserts its exact expected result.

### Newman

```bash
npm run test:postman
# or, against another host:
npx --yes newman@6.2.3 run postman/hotel-offer-orchestrator.postman_collection.json \
  --env-var baseUrl=http://your-host:3000 --timeout-request 40000
```

Newman is pinned and run through `npx`. It is not a project dependency, so its own dependency tree stays out of the lockfile and the image. The failure-simulation requests take about 1.5 s each because each failing supplier is retried 3 times.

## Deployment on a Docker host

The stack runs unchanged on any Linux host with Docker Engine and Compose v2, either amd64 or arm64; all images and the Temporal native module support both. Allow about 1 GB of RAM for the containers.

```bash
git clone <repository-url> hotel-offer-orchestrator && cd hotel-offer-orchestrator
cp .env.example .env
docker compose build api
docker compose up -d --wait
curl -fsS http://localhost:3000/health
```

- Services restart automatically (`restart: unless-stopped`). The Temporal history persists in the `temporal-data` volume.
- Only the API port is published on all interfaces. Redis (6379) and the Temporal UI (8233) are bound to `127.0.0.1`, and the Temporal gRPC port is not published.
- For public HTTPS, put a reverse proxy such as Caddy or nginx with Let's Encrypt in front of port 3000. Open only 80 and 443 in the firewall, and bind the API to localhost with `API_PORT=127.0.0.1:3000` in `.env`.

No live deployment is included with this submission.

## Known limitations and production considerations

- **Temporal dev server:** `temporal server start-dev` with SQLite suits this assessment but is not production-grade. Production would use a Temporal cluster with PostgreSQL or Cassandra, or Temporal Cloud.
- **Mock supplier data:** suppliers are mocked with deterministic fixtures served by the API itself. Real suppliers would need their own URLs, authentication and rate limits.
- **Request-scoped Redis data:** each search writes its own key with a one-hour TTL. There is no cross-request caching, and Redis has no persistence.
- **Supplier cancellation:** activities do not heartbeat, so cancelling a workflow does not interrupt a supplier request that is already running. That request is bounded by the 3 s HTTP timeout.
- **Redis reconnection:** after a Redis outage, the client reconnects with a 1–5 s backoff. The first successful search can arrive a few seconds after Redis is back; requests during the outage get a `503`.
- **Unknown routes:** these return Express's default HTML `404`, not JSON.
- **Not included:**
  - authentication;
  - rate limiting;
  - TLS termination;
  - metrics and tracing;
  - horizontal scaling. A single worker is enough here, and Temporal allows more workers on the same task queue.
