# @iveri/nest-sdk

The NestJS plumbing every Iveri service shares: request context, authentication and
authorization, typed exceptions, tenant-scoped persistence, config validation, health endpoints,
Redis, rate limiting, metrics and error reporting.

Release `0.25.0` is **native ESM** (`"type": "module"`, compiled under `nodenext`) and moves
every peer to what the fleet runs:

| Peer                    | Range     | Note                                                          |
| ----------------------- | --------- | ------------------------------------------------------------- |
| `@nestjs/*`             | `^12.0.0` | NestJS 11 dropped                                             |
| `typeorm`               | `^1.1.0`  |                                                               |
| `ioredis`               | `^6.0.0`  |                                                               |
| `@sentry/node`          | `^11.0.0` | see _Error reporting_ — `sendDefaultPii` is gone              |
| `class-validator`       | `^0.15.0` |                                                               |
| `@prometheus-io/client` | `^0.16.0` | **replaces `prom-client`**, which npm marks as replaced by it |

Every entry point offers exactly `types` and `default`; `typesVersions` is gone, so a consumer
compiles with `moduleResolution: nodenext`. Node 26 still `require`s the build. Three changes
of substance ride along:

- **`@iveri/nest-sdk/e2e`** — the Testcontainers harness twelve services each carried a copy
  of. See its section below.
- **One rule assigns a correlation id: `assignCorrelationId`.** The logger (as pino-http's
  `genReqId`), `CorrelationIdMiddleware` and `GlobalExceptionFilter` all call it, so an error that
  escapes before the middleware no longer answers `""`, and the six services' own `genReqId`
  copies — which accepted an empty or oversized header the middleware then replaced, logging one id
  and answering another — become one import.
- **Sentry's own collection is switched off category by category** (`DATA_COLLECTION`), and
  `scrubEvent` now also strips stack-frame local variables.

Release `0.17.1` fixes the HTTP middleware reading `request.path`. Nest mounts middleware per
matched route, so Express reports `path` as `/` and puts the real path in `baseUrl` — the
ignored-route check therefore matched nothing and the scrape endpoint counted its own scrapes.
It now reads `originalUrl`. The same investigation disproved a claim this README made: Nest
404s an unregistered path **before** middleware runs, so unmatched requests are not counted
unless a service has a catch-all route.

Release `0.17.0` changes how a queue-depth collector or metric source reaches `MetricsService`:
a feature **registers** its own with `registerQueueDepthCollector` / `registerSource` instead of
being listed in `MetricsModule.forRoot`. The old shape could not work — `MetricsModule` is
`@Global()`, so Nest puts it in every module's context, and a global module that also imported
the feature modules sits on both sides of a cycle. Nest does not report that as an error: it
hangs inside `compile()` until the caller times out, logging nothing. Registration also keeps
the dependency pointing the way a shared package needs it to, with features knowing about
metrics and metrics knowing nothing about features.

Release `0.16.0` adds the pieces a service needs to measure **its own domain**, not just its
HTTP surface: `MetricsService.counter/gauge/histogram` factories, an in-flight request gauge,
a general `MetricSource` for anything that must be sampled at scrape time, and
`DatabasePoolMetricSource` on top of it for connection-pool saturation.

Release `0.15.0` fills in `observability/` — a Prometheus scrape endpoint with HTTP and
queue-depth metrics, and a Sentry seam wired into `GlobalExceptionFilter`. It adds two **peer
dependencies**, `prom-client` and `@sentry/node`, which every consumer must install directly.
The scrape route is excluded from a service's global prefix with `METRICS_ROUTE_EXCLUSIONS`,
spread alongside `HEALTH_ROUTE_EXCLUSIONS`.

Release `0.14.0` moves `@iveri/contracts` from a **dependency to a peer dependency**. It was
installing a second, older copy of the package underneath the SDK, so anything the SDK typed
against `UserPermission` saw whichever version the SDK's own caret range resolved — a permission
added to contracts was then unusable with `@RequirePermission()` until the SDK was re-released,
and the error (`UserPermission.X is not assignable to UserPermission`) names one type twice and
says nothing about why. **Every consumer must have `@iveri/contracts` as a direct dependency at
`>=0.16.0`** — they all did already; this makes it the contract. Check with
`pnpm ls @iveri/contracts --depth 2`, which should now show exactly one copy.

Release `0.13.0` splits the health endpoint into the three orchestrator probes — `/health/live`,
`/health/ready` and `/health/startup` — and **removes the bare `GET /health`**. Consumers exclude
the probes from their global prefix with `HEALTH_ROUTE_EXCLUSIONS`, and the `ReadinessCheck`
interface is now `HealthCheck`, since the same check can gate readiness, startup or both.

Release `0.10.0` aligns the SDK with `@iveri/contracts` `0.14.x`, including the messaging permission
catalogue. Release `0.9.0` aligned the SDK with `@iveri/contracts` `0.13.x`, including the billing invoice permission
catalogue alongside the tenant-scoped MCP
registry permission contract used by `unibox-ai`.

```bash
pnpm add @iveri/nest-sdk @iveri/contracts
```

Import from an entry point only — the root, `/e2e`, `/licence`, `/service-token`, `/storage` or `/testing` —
never `@iveri/nest-sdk/dist/...`.

```ts
import { BaseEntity, BaseRepository, GlobalExceptionFilter, RequestContext, validateEnv } from '@iveri/nest-sdk';
```

Backend only. Anything a browser needs lives in `@iveri/contracts`.

---

## `repository/` — tenant scoping is the default

The most important thing in this package. `BaseRepository` takes a **required** `tenantId` on
every method and applies it to the criteria itself. There is no unscoped overload, so a
cross-tenant read is not something to remember to prevent — it is not reachable.

```ts
@Injectable()
export class ConversationRepository extends BaseRepository<ConversationEntity> {
    constructor(dataSource: DataSource) {
        super(dataSource, ConversationEntity);
    }
}
```

Two details that matter:

- A caller-supplied `tenantId` in a `where` clause is **overridden**, not honoured. Scoping a
  caller can override is not scoping.
- An array `where` is TypeORM's OR, and every branch gets its own tenant predicate. Scoping
  only the first branch is the exact bug this exists to prevent.

`updateOneById` strips `id`, `tenantId` and the timestamps from the values, so an update can
never hand a row to another tenant.

For a query the typed methods cannot express, use the protected `scopedQueryBuilder`, which
returns a builder with the tenant predicate already applied. `andWhere` narrows within the
tenant; **`orWhere` widens past it** — bracket your alternatives instead.

Every method takes an optional `manager?: EntityManager`, so any operation can be pulled into
a caller's transaction.

## `entity/` — `BaseEntity`

`id`, `tenant_id`, `created_at`, `updated_at`, `deleted_at`, with column names spelled out
explicitly per `.claude/rules/sql.md`. Soft delete via `@DeleteDateColumn`.

`tenantId` is unconditional. Identity's `tenant` table sets `tenant_id = id`; that redundancy
is deliberate, and it is what lets `BaseRepository` protect every table without exceptions.

## `exception/` — typed failures, one renderer

Business code throws a `DomainException` subclass and never touches a status code.
`GlobalExceptionFilter` is the only thing that turns one into an HTTP response.

```ts
throw new ResourceNotFoundException('Tenant not found', { id });
```

Register the filter so it participates in DI:

```ts
providers: [
    {
        provide: APP_FILTER,
        useFactory: (config: ConfigService) =>
            new GlobalExceptionFilter({ exposeInternalErrors: config.get('NODE_ENV') === Environment.LOCAL }),
        inject: [ConfigService],
    },
];
```

It also handles what business code did not throw:

- **`ValidationPipe` failures** — per-field constraint messages lifted into
  `details.violations` rather than flattened into one string.
- **Postgres `23505` / `23503` / `23514`** — a unique-violation race surfaces as a clean 409
  instead of a 500. Duck-typed, so the SDK takes no type-level dependency on the driver.
- **Everything else** — 500 with a generic message. The real message and stack are logged and
  never returned unless `exposeInternalErrors` is on, which is for local development only.

5xx logs with a stack; 4xx logs at warn without one. Both carry the correlation id.

Add a service-specific failure by extending `DomainException`:

```ts
export class ConversationClosedException extends DomainException {
    readonly code = ErrorCode.UNPROCESSABLE_ENTITY;
    readonly status = HttpStatus.UNPROCESSABLE_ENTITY;
}
```

## `context/` — correlation id and `RequestContext`

Two different things, deliberately.

**`CorrelationIdService`** is ambient, via `AsyncLocalStorage`. It has to reach code that
never sees a request — a repository logging a slow query, a processor publishing for a request
that ended minutes ago. Apply `CorrelationIdMiddleware` in `AppModule`:

```ts
export class AppModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
        consumer.apply(CorrelationIdMiddleware).forRoutes('*');
    }
}
```

It echoes an incoming `x-correlation-id` and mints one otherwise, and writes it onto the
response. The rule lives in `assignCorrelationId` — trimmed, non-empty, at most 128 characters —
and the logger runs before any middleware, so pass it as pino-http's `genReqId` too:

```ts
pinoHttp: { genReqId: (request) => assignCorrelationId(request), customProps: (request) => ({ correlationId: request.id }) }
```

`GlobalExceptionFilter` applies the same rule to an error that escapes before the middleware ran,
so no response carries an empty id.

**`RequestContext`** is explicit. It carries `tenantId`, `userId`, `permissions`, `locale` and
`correlationId`, is built once at the edge from the authenticated principal, and is threaded
through the service DTO layer. It is never reconstructed from headers deeper in the stack, and
`tenantId` never comes from a request body — that is the multi-tenancy guarantee in one
sentence.

`@CurrentRequestContext()` hands it to a controller and **throws** when nothing populated it.
An endpoint reaching a handler with no context is misconfigured, and failing loudly there is
the difference between a 401 and a query that silently runs untenanted.

> The guard that populates it is `AuthGuard`, below — it moved here in 0.3.0. A service
> narrowing the context to `AuthenticatedRequestContext` gets `apiKeyId` alongside `userId`.
> `@CurrentAuth` — named in the workspace guide — was never built; `@CurrentRequestContext()`
> with a narrowed parameter type does the same job with one decorator instead of two.

## `config/` — validate at startup, or do not start

```ts
export class AppEnvConfig extends BaseEnvConfig {
    @IsString()
    @IsNotEmpty()
    DATABASE_URL: string;
}

ConfigModule.forRoot({ isGlobal: true, validate: (raw) => validateEnv(AppEnvConfig, raw) });
```

Throwing here is the point. A service that starts with a missing `DATABASE_URL` fails on the
first request that needs it — in production, as a 500 whose stack says nothing about config.
Failing at startup makes it a container that never passes its health check and a deploy that
rolls itself back.

Every failure is reported at once, not just the first. `enableImplicitConversion` is off on
purpose: every environment variable arrives as a string, and implicit conversion would coerce
`PORT=abc` to `NaN` and pass it. Declare `@Type(() => Number)` instead.

## `health/`

```ts
HealthModule.forRoot({ checks: [DatabaseReadinessCheck] });

// Readiness and startup differ when a dependency is required to boot but survivable to lose.
HealthModule.forRoot({ checks: [], startupChecks: [RedisStartupCheck] });
```

Three probes, because an orchestrator has three questions and three different remedies:

| Route             | Question                 | Failure remedy                      |
| ----------------- | ------------------------ | ----------------------------------- |
| `/health/live`    | Is the process running?  | Kill and restart the container      |
| `/health/ready`   | Can it serve now?        | Take the instance out of rotation   |
| `/health/startup` | Has it finished booting? | Kill a container that never came up |

**Liveness touches nothing.** A database blip that fails liveness gets the container killed,
turning a recoverable outage into a crash loop. **Readiness runs `checks`** and returns 503
when any is down. **Startup runs `startupChecks`** — defaulting to `checks` — and **latches**:
once they have all passed once it keeps answering 200, because after boot a dependency failure
should drain traffic rather than restart the process, and that is readiness's job.

**There is no bare `GET /health`.** It was ambiguous about which of the three it answered, and
the two plausible readings have opposite remedies. It was removed in 0.13.0.

`DatabaseReadinessCheck` runs `SELECT 1` rather than reading `dataSource.isInitialized` — that
flag stays `true` after the connection drops.

Every route is `VERSION_NEUTRAL` and `@Public()`. **A probe URL must not move when the API
contract version does** — under URI versioning an unmarked controller lands on `/v1/health`,
so shipping v2 silently breaks every probe configured against v1. And a load balancer holds no
credentials, so a global `AuthGuard` that does not honour `@Public()` 401s the probe and takes
the whole service out of rotation. Version 0.1.0 shipped without either; 0.1.1 adds them.

Exclude the probes from the global prefix with the exported list rather than by hand, so a
route added here cannot end up served from `/api/health/...` in one service and `/health/...`
in the next:

```ts
app.setGlobalPrefix('api', { exclude: [...HEALTH_ROUTE_EXCLUSIONS] });
```

### A server told to stop answers what is open, and ends

Closing a Node server refuses new connections and closes the idle ones, but a connection in use stays open and takes the
next request as if nothing had happened. A caller that never pauses keeps such a process alive until the platform kills
it, in the middle of an answer: for identity that was a session renewal whose answer never arrived, and a person signed
out. `HealthModule` therefore also ends the server, and a service needs no line for it beyond `enableShutdownHooks()`:

- **Every answer says `Connection: close`** once the stop has begun, so its connection takes no further request.
- **`/health/ready` is 503** from the same moment, for whoever still asks over an open connection, or while background
  work finishes. A new connection is refused as soon as the listener closes, which a load balancer counts as down too.
  There is no delay between the two: ECS stops sending before it signals. A platform that signals first needs a pause
  of its own (Kubernetes: a `preStop`).
- **Open answers have `stopLimitMs`, 8 seconds by default**, long ones such as a file included. What is still open then
  is cut, so that the process closes its database and Redis itself. The platform has to wait longer than this before it
  kills the process, so say it explicitly: Docker Desktop was measured to wait only 3 seconds where nothing is set.
  Nest's `forceCloseConnections` is wrong here: it cuts open answers at once.
- **A websocket has no end to wait for, so its adapter closes it at the stop**, and the client connects again
  (`chat-realtime`'s `RedisIoAdapter.close` is the example). An adapter that overrides `close` without closing the
  sockets holds the server open; what nobody closed is cut at the limit too.
- **Work that has to be waited for belongs in `beforeApplicationShutdown`**, never in `onModuleDestroy`: the stop begins
  there, and Nest runs those hooks one module after the other. `finishBeforeStop(promise)` does the waiting for a piece
  of work without a hook of its own; every `OutboxProcessor` cycle is given to it.
- **What an open answer needs closes last**, in `onApplicationShutdown`: the SDK's `RedisModule` and TypeORM already do.
  A client closed in `onModuleDestroy` fails the requests that still use it.
- **Long background work must not count on the time after the limit.** It shares one clock with the open answers: with
  the default limit and a platform that kills after 10 seconds, about 2 are left. So stop claiming at once
  (`onModuleDestroy`), wait only for a step that ends within a few seconds (`beforeApplicationShutdown`), and split longer
  work into claimed steps, each saved before the next, so that another process takes over what was not finished. Where a
  step cannot be that short, give the container a longer grace period (`stop_grace_period`, ECS `stopTimeout`).

## `auth/` — verifying an identity token

`AuthModule`, `AccessTokenService`, `AuthGuard`, `PermissionGuard`, `@RequirePermission()`,
`@Public()`, and `AuthenticatedRequestContext`.

```ts
// app.module.ts
AuthModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
        secret: configService.get('JWT_SECRET', { infer: true }),
        issuer: configService.get('JWT_ISSUER', { infer: true }),
        audience: configService.get('JWT_AUDIENCE', { infer: true }),
    }),
});

// …and register the guards yourself, in the order this service wants:
providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
];
```

```ts
@Public()
@Post('login')
login(@Body() body: LoginInputDto) {}

@RequirePermission(UserPermission.UNIBOX_MESSAGE_SEND)
@Post(':conversationId/messages')
sendMessage() {}
```

Register `AuthGuard` globally and treat `@Public()` as the exception. **Authentication as the
default is what makes a forgotten decorator fail closed**; opt-in guards fail open, silently, on
the one route nobody re-reviewed.

**`AuthGuard` judges HTTP requests only, and steps aside for a WebSocket or RPC context.** Since
NestJS 12 a global guard also runs on every gateway message handler (NestJS 11 never applied one),
and a socket message has no headers to read — so a gateway authenticates its socket itself, once,
in `handleConnection`, and authorizes what it does with that socket some other way: the realtime
gateways use signed subscription grants. **A gateway that skips that handshake check is
unauthenticated**, exactly as it was under NestJS 11. `PermissionGuard` deliberately does _not_
step aside: a `@RequirePermission` on a socket handler finds no request context and refuses, which
is loud, where ignoring it would be a permission that silently grants nothing.

**This module verifies and cannot sign.** There is no `sign` method and no `signOptions`, on
purpose: the moment a consuming service can issue a token it becomes a second identity provider,
and the shared secret stops being a verification key and starts being a minting key in every repo
that holds it.

**The guards are exported as classes, not registered by the module.** Guard _order_ is a
service-level decision with real consequences — `conduit-api` puts its rate limiter between
authentication and authorization so a caller hammering a route they lack permission for is slowed
down rather than merely refused. A module that registered its own `APP_GUARD` would take that
decision away and hide it.

### `PlatformWorkspaceGuard` — routes only Iveri's operators may use

A route that reads or changes other companies' data needs a `platform:*` permission **and** a token issued in Iveri's
operator workspace, which the service knows as `PLATFORM_TENANT_ID` (validated at startup, read through its own
`ConfigService`). Put the guard on the controller with `@UseGuards(PlatformWorkspaceGuard)`, so it runs after the global
guards: no token is a 401, a missing permission is a 403 from `PermissionGuard`, and the right permission from any other
workspace is a 403 from this guard. Unset, every such route is refused. Identity and billing wrote it first; the
product backoffices are why it lives here.

### Why it lives here, and what stayed behind

Extracted when `unibox-api` became the **third** consumer. `conduit-api` was the second and it was
not extracted then; on the third it stopped being a judgement call, because three copies of the
code that decides who may do what is how a security control diverges silently — the same argument
that moved the token bucket in 0.2.0.

`iveri-identity-api` keeps its own guard, and that is not a leftover. Identity's has a second,
API-key branch it can afford because the key is a row in its own database. Every other service
would have to call identity to check one, which is the exact cost the stateless-JWT design exists
to avoid — so a verifying service has one branch, and a machine gets in by trading its key for a
token at identity's `POST /auth/token`.

`AuthenticatedRequestContext` carries **both** `userId` and `apiKeyId`, exactly one of them set.
Code that attributes a change to a person must handle `null`: a service token's `sub` is an
`api_key.id`, and writing it to `userId` puts it in audit columns naming somebody who does not
exist.

## `encryption/` — envelope encryption for customers' credentials

```ts
// The service declares ENCRYPTION_KEY on its own env config; this reads it.
providers: [EncryptionService];

const stored = encryptionService.encrypt(signingSecret);
const secret = encryptionService.decrypt(stored);
```

§11 forbids a plaintext column for anything a customer would call a credential. Across the fleet
that is Conduit's provider signing secrets and its customers' OAuth credentials, and Unibox's
channel ingest secrets.

**Envelope, not direct encryption.** Every value gets its own random data key and the master key
wraps only that. Encrypting values directly with the master key is simpler and is the thing to
avoid: rotating the master would then mean decrypting and re-encrypting every row, and one key
would cover unbounded data in a single nonce space. With an envelope, rotation rewrites only the
wrapped keys — and `wrapDataKey`/`unwrapDataKey` is a one-class change away from being a KMS call,
which is the reason to structure it this way before deploying rather than after.

The stored form is `v1.<wrapIv>.<wrappedKey>.<wrapTag>.<iv>.<ciphertext+tag>`, all base64 — which
never emits `.`, so parsing is total. **The `v1` marker is load-bearing**: a KMS-wrapped `v2` is
recognised by its prefix and `v1` rows keep decrypting through the old path, so the wrapper can be
replaced without rewriting every row in one transaction and hoping nothing was written meanwhile.

AES-256-GCM, so a tampered ciphertext **fails** rather than decrypting to plausible garbage. A
secret that silently decrypted to the wrong bytes would present as "the provider changed their
signature format", sending somebody to debug a third party over a corrupted row of ours.

`secretsMatch` sits beside it: constant-time comparison for signatures and shared secrets. `===`
stops at the first differing byte and leaks the expected value one byte at a time.

Extracted from `conduit-api` in 0.4.0, when `unibox-api` became the second service holding
customer credentials — and it gained the specs it had never had on the way across.

---

## `redis/` and `rate-limit/` — a token bucket, and the connection under it

Extracted from `conduit-api` once `iveri-identity-api` became the second consumer, not designed
in advance. `ioredis` is a **peer dependency**: the root barrel loads it, and every service with
a public endpoint needs a limit on it (§17).

```ts
// app.module.ts
RedisModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
        url: configService.get('REDIS_URL', { infer: true }),
        commandTimeoutMs: configService.get('REDIS_COMMAND_TIMEOUT_MS', { infer: true }),
    }),
}),
RateLimitModule.forRoot({ namespace: 'conduit' }),
```

```ts
const decision = await this.rateLimitService.consume({
    input: {
        scope: RateLimitScope.AUTH, // your enum — see below
        hashTag: hashRateLimitIdentifier(tenantSlug),
        policy: { perMinute: 30, burst: 10 },
        now: new Date(),
    },
});
```

Four things about it are decisions rather than details:

- **It fails open.** Unreachable Redis means the request is allowed and `isEnforced` is `false`.
  Rate limiting bounds resource exhaustion; it authorizes nothing, and the checks that decide
  whether a caller may be here at all fail closed without touching Redis. A service wanting the
  opposite reads `isEnforced` and refuses at its own call site, where the reasoning is visible —
  there is no flag for it, because taking a whole surface down should not be a boolean.
- **A bucket, not a window.** A fixed window lets a caller spend a full allowance either side of
  a boundary, and conflates the sustained rate with the burst. Real traffic arrives in spikes.
- **`scope` is a `string`, not an SDK enum.** Which surfaces exist and which deserve their own
  bucket is the genuinely service-specific part. Declare your own enum and pass a member.
- **No URL is a supported state.** `RedisService.getClient()` returns `null` and consumers
  degrade. Whether that is acceptable is a question about your service — enforce it in your own
  env validation, where the condition can be written honestly.

**The guard is not here**, on purpose. How a key is chosen — which route counts against which
identity — belongs beside the routes it protects. `conduit-api`'s `RateLimitGuard` is the
reference: ingress per endpoint token before any database read, everything authenticated per
principal with no decorator.

Keys are `<namespace>:ratelimit:<scope>:{<hashTag>}[:<suffix>]`. The braces are a cluster hash
tag — single-key operations do not need one, but adding tags later means rewriting keys a live
system is already reading. Run anything that is itself a credential through
`hashRateLimitIdentifier` first; Redis keys surface in `MONITOR`, `SLOWLOG` and `--bigkeys`.

---

## `observability/` — metrics and error reporting

`MetricsModule.forRoot(...)` registers `GET /metrics` and counts every request. It is
`@Global()` and applies its own middleware, so a service imports it once and nothing else has
to be wired:

```ts
MetricsModule.forRoot({
    serviceName: 'conduit-api',
    queueDepthCollectors: [DeliveryRepository, DispatchRepository],
    imports: [DeliveryModule, DispatchModule],
});
```

```ts
app.setGlobalPrefix('api', { exclude: [...HEALTH_ROUTE_EXCLUSIONS, ...METRICS_ROUTE_EXCLUSIONS] });
```

Three rules hold the design together, and all three are about **cardinality**, which is the way
a metrics system is normally ruined:

- **The `route` label is the route pattern, never the URL.** `conduit-api` serves
  `/ingress/:ingressToken/*path`, so labelling by URL would mint a permanent time series per
  ingress token — an unbounded set chosen by people outside the company. It is also the reason
  this is **middleware and not an interceptor**: an interceptor never sees a 404, so a scanner
  would leave no trace in the request rate at all. Unmatched requests are bucketed under
  `unmatched`.
- **No tenant label, ever.** Tenants are unbounded and grow with the business, and the scrape
  endpoint is unauthenticated — keeping tenant identifiers out of it by construction is what
  makes that acceptable. Per-tenant questions belong to `iveri-billing-api`'s usage metering and
  to the structured logs, both of which are built for them.
- **Queue depth is read at scrape time, not written by the processor.** A gauge the processor
  updates goes stale exactly when the processor stops, which is the moment the number matters.
  A collector that throws leaves _no_ series for its queue rather than its last value: a gap is
  honest about not knowing, and a stale number is a claim that the backlog is fine made by the
  one component that just proved it cannot see the backlog.

### Domain metrics

A feature registers its own metrics through `MetricsService` rather than importing
`@prometheus-io/client`, so ten services do not each register into a registry slightly differently:

```ts
@Injectable()
export class DeliveryMetrics {
    private readonly attempts: Counter<'outcome'>;

    constructor(metricsService: MetricsService) {
        this.attempts = metricsService.counter({
            name: 'conduit_delivery_attempts_total',
            help: 'Delivery attempts, by outcome.',
            labelNames: ['outcome'],
        });
    }
}
```

A metric name and its label set are a **contract** — alert rules and dashboards are written
against them, so renaming one empties a graph rather than breaking a build. Registering the same
name twice throws, deliberately: it means two features believe they own one metric, and the
values would interleave while both kept looking plausible.

`MetricSource` covers anything that must be **sampled when the scrape arrives** rather than
written as it happens, for the same reason queue depth is: a value the application pushes goes
stale exactly when the application stops doing the thing that pushes it. A pool at its limit is
the example — the requests that would have updated a pushed gauge are the ones stuck waiting.
`DatabasePoolMetricSource` reports `total`, `idle`, `in_use` and `waiting`; **`waiting` above
zero is the number that matters**, because from outside the process pool exhaustion is
indistinguishable from a slow database. Provide it in the service's own `AppModule`, where the
`DataSource` and `MetricsService` are both already in scope — it registers itself on init.

A feature that owns a durable queue registers its repository, which is where the `COUNT` belongs:

```ts
@Injectable()
export class DeliveryQueueMetrics implements OnModuleInit {
    constructor(
        private readonly metricsService: MetricsService,
        private readonly deliveryRepository: DeliveryRepository,
    ) {}

    onModuleInit(): void {
        this.metricsService.registerQueueDepthCollector(this.deliveryRepository);
    }
}
```

A feature that owns a **retention sweep** registers it with `RetentionSweepMetrics`, which is the
one place in this package where a **pushed** gauge is correct:

```ts
const SWEEP = 'taxi-ride-location';

@Injectable()
export class RideRetentionService {
    constructor(private readonly sweepMetrics: RetentionSweepMetrics) {
        this.sweepMetrics.register(SWEEP);
    }

    @Cron(CronExpression.EVERY_HOUR, { name: 'taxi-ride-retention-sweep' })
    async sweep(): Promise<number> {
        const expired = await this.work();
        this.sweepMetrics.recordSuccess({ sweep: SWEEP, rows: expired });
        return expired;
    }
}
```

The reasoning is the **inverse** of queue depth's. There a pushed value goes stale exactly when
the processor stops, so a stale number claims the backlog is fine at the moment we proved we
cannot see it. Here the staleness _is_ the signal — the question is whether the thing that pushes
has run — so `iveri_retention_sweep_last_success_timestamp_seconds` is compared against `time()`
by a rule generic over the `sweep` label, and a seventh sweep needs no `iveri-infra` change.

**`register` in the constructor is what lets that rule see the worst case.** A sweep whose cron
was never wired produces no series at all, and a comparison against `time()` would match nothing —
silent about the loudest failure. Seeding with the process clock turns it into a series that stops
advancing, which wants the same remedy as every other way a sweep stops. `recordSuccess` is called
**after** the work, so a sweep that throws partway records nothing and its gauge ages.

`iveri_retention_sweep_rows_total` rides along and **nothing alerts on it**: a sweep that expires
nothing is the normal state most hours, so there is no threshold to write. It earns its place on a
dashboard, where a timestamp that advances while the count never moves — on a service whose tables
are visibly growing — is a query that stopped matching, which the liveness gauge alone cannot tell
from a correctly idle sweep.

### Error reporting

`ErrorReporterModule.forRootAsync(...)` provides `ErrorReporterService`. **A missing DSN is a
supported state** — locally there is no tracker and errors go to structured logs — so every
capture becomes a no-op and nothing else changes. Pass the resolved service to the filter, which
is where the decision about _what_ is worth reporting lives:

```ts
new GlobalExceptionFilter({ exposeInternalErrors, reporter: errorReporterService });
```

Only **5xx** and genuinely unhandled failures are captured. A 4xx is the caller getting it wrong
and the system saying so correctly, and capturing all sixteen typed domain exceptions buries the
one real bug under a week of validation failures. Health and metrics routes are excluded too — a
readiness probe answers 503 for as long as a dependency is down.

**Sentry 11 collects every category of request data by default** — bodies, cookies, headers,
query strings, database query parameters. `DATA_COLLECTION` names each category and switches it
off, typed `Required` so a category a later release adds fails the build until somebody decides
about it. Everything that still leaves the process goes through `scrubEvent`, the second line of
the safety case for sending errors off the machine. The request is reduced to its **method** and an **allowlist** of
headers; the body, the URL, the query string and the cookies are dropped. That is not
over-caution: `conduit-api` is holding a customer's Meta or Stripe payload when it throws, its
ingress URL contains the credential authorising posts to that endpoint, and
`iveri-identity-api` handles passwords and refresh tokens on exactly the routes most likely to
fail. Values under keys naming a secret are redacted recursively, to a bounded depth, and every
stack frame's local variables are dropped — a login handler's frame holds the password it was
checking.

Tenant ids **are** tagged on an error report while being forbidden as a metric label. That looks
inconsistent and is not: a Prometheus label is a stored time series and an unauthenticated
exposure, a Sentry tag is neither, and "which customer hit this" is the first question anyone
asks about an error.

### Request lines

nestjs-pino writes a request's whole address and its parsed query by default, so a search for a phone number would sit in
the log. Every service gives pino-http this serializer:

```ts
pinoHttp: {
    serializers: {
        req: requestLogLine();
    }
}
```

It leaves out the query, the matched parameters and the `referer`. A service whose **path** holds a secret, such as the token
of a link, also passes `path`: `requestLogLine({ path: hideLinkToken })`, and gives the exception filter the same function,
`new GlobalExceptionFilter({ path: hideLinkToken })`: a refused request has a second line, written by the filter. Headers with
a credential stay in the service's own `redact` list.

---

## `@iveri/nest-sdk/storage` — one service's object bucket

**Imported from its own entry point, never the root barrel**, because `@aws-sdk/client-s3` is an
optional peer: a service that does not store objects has not installed it, and a root barrel that
reached for it would make this whole package unloadable there. 0.22.0 shipped exactly that
mistake, and `scripts/verify-entry-points.mjs` now loads the built root in a child process with
the optional peers made unresolvable, which is the only thing that proves a consumer without them
can import it.

```ts
import { ObjectStorageModule, ObjectStorageService } from '@iveri/nest-sdk/storage';
```

```ts
ObjectStorageModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
        bucket: configService.get('PRODUCT_IMAGE_BUCKET', { infer: true }),
        endpoint: configService.get('PRODUCT_IMAGE_ENDPOINT', { infer: true }),
        timeoutMs: configService.get('PRODUCT_IMAGE_TIMEOUT_MS', { infer: true }),
    }),
});
```

Extracted from `delivery-api`'s proof-photo storage when `commerce-api` became the second
consumer. `put` and `remove`, with the S3 client built from options.

**A bucket per service, never a shared one.** Delivery keeps private evidence and a catalogue
keeps public images; the two want different policies on the bucket itself, so the wiring is what
repeats and the bucket is not.

**`@aws-sdk/client-s3` is an _optional_ peer dependency**, unlike every other peer here. Two of
twelve services need object storage and the AWS SDK is large, so making every image carry it is a
real cost. A service that imports this module declares the dependency itself.

**Not `@Global()`, unlike `RedisModule`.** One Redis connection is wanted everywhere; a bucket
belongs to the feature that owns the objects in it, and a second bucket in one service is a
realistic future a global provider would make awkward.

### What is deliberately not in it

| Left in the service            | Why                                                                                                                                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image decoding and re-encoding | `delivery-api` forces every proof photo to JPEG because uniform evidence is the point; a product image keeps its own format and transparency. Different policies over the same library, so extracting one now would mean designing against a real implementation and a guess |
| A `publicUrl` helper           | A public address depends on a CDN domain the bucket does not know about, and only one of the two consumers needs one                                                                                                                                                         |
| Retention sweeps               | Which objects may go, and when, is domain knowledge — the module only reports whether one is gone                                                                                                                                                                            |

`remove` **answers `false` rather than throwing**, because its caller is usually a retention
sweep: a storage outage must leave the row untouched and be retried, since a row marked purged
while its object survives is the one outcome nobody would notice. `put` throws
`ServiceUnavailableException` and never forwards the provider's message, which can name the
bucket and a key — and a key is often a tenant's id.

## `@iveri/nest-sdk/service-token` — one credential, exchanged once

```ts
ServiceTokenModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
        identityApiUrl: configService.get('IDENTITY_API_URL', { infer: true }),
        identityApiKey: configService.get('IDENTITY_API_KEY', { infer: true }),
        timeoutMs: configService.get('IDENTITY_TIMEOUT_MS', { infer: true }),
        refreshSkewSeconds: configService.get('SERVICE_TOKEN_REFRESH_SKEW_SECONDS', { infer: true }),
    }),
});
```

A service presents its tenant-scoped identity API key to `POST /auth/token` and gets back a
short-lived JWT every other service can verify locally. **That indirection is the point**, and
`conduit-api`'s guide records why: a service cannot check an API key without calling identity on
its own hot path, which is exactly the cost the stateless-JWT design was made to avoid.

**Extracted at the seventh copy**, well past the second-consumer rule. The six in `taxi-api`,
`delivery-api`, `iveri-mobility-api`, `iveri-notification-api`, `unibox-api` and `commerce-api`
were measured the way the outbox family was — normalising identifiers and diffing:

| Pair                                   | Differing lines | What actually differed                            |
| -------------------------------------- | --------------- | ------------------------------------------------- |
| `taxi-api` vs `iveri-mobility-api`     | **2**           | A message string, one of them a typo              |
| `taxi-api` vs `delivery-api`           | 25              | Brace style, error wording                        |
| `taxi-api` vs `commerce-api`           | 29              | An inlined type, a module constant for the skew   |
| `taxi-api` vs `unibox-api`             | 57              | The above, plus logging a refusal before throwing |
| `taxi-api` vs `iveri-notification-api` | 67              | The above, plus `isConfigured()`                  |

The **logic** is the same in all six; the line counts are formatting plus three small knobs, all
of which the shared version carries. A fleet-wide note had claimed they were separated by
"cosmetic differences", which was only true of the first row.

### Why it is its own entry point

`@nestjs/axios` and `axios` are **optional** peers, and **seven of fifteen services do not have
them** — `conduit-api` and `iveri-identity-api` among them. Exporting this from the root barrel
would make `require('@iveri/nest-sdk')` throw in all seven, which is the 0.22.0 defect exactly.
`verify-entry-points.mjs` catches it: adding the export and running `pnpm build` fails with
`Cannot find module '@nestjs/axios'`, which is how this placement was confirmed rather than
assumed.

### `@Global()`, unlike `ObjectStorageModule`

A bucket belongs to the feature that owns the objects in it, so a second one in a service is a
realistic future. There is exactly **one** identity credential per deployment, and a second
instance would be a second cache — which is not untidy but wrong: two caches mint two tokens
from one API key, doubling the exchanges identity sees and halving the value of the single-flight
guard. `commerce-api` records reaching the same conclusion about its own client the moment a
second consumer appeared.

### The three behaviours that are decisions

- **The in-flight promise is correctness, not an optimisation.** A processor waking several
  claims at once would otherwise mint a token per claim, multiplying the exchanges identity sees
  by the batch size — on the one endpoint deliberately rate limited per account. A failure is
  never cached: `finally` clears the promise, so one unreachable identity does not make every
  later call reuse the rejection.
- **A 2xx is narrowed, never cast.** The wrong shape would otherwise cache `undefined` as a
  bearer token and fail every downstream call with a 401, which reads as a permission problem
  rather than a malformed reply.
- **A refusal is logged as well as thrown, and carries only its status.** The exception reaches a
  caller who can only retry, while a refused credential is an operator's problem — and the status
  is the whole diagnosis (401 a wrong or revoked key, 403 one missing a permission). The response
  body can quote the credential back, so it is never forwarded.

**An absent credential is a supported state.** `isConfigured()` is how a service whose outbound
work sits behind a feature flag refuses to arm a processor that could only ever fail, rather than
discovering the gap on the first attempt and dead-lettering a row for it.

## `@iveri/nest-sdk/licence` — whether a company may use this product

```ts
LicenceModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
        product: IveriProduct.HR,
        isEnabled: configService.get('HR_LICENCE_CHECK_ENABLED', { infer: true }) === true,
        billingApiUrl: configService.get('BILLING_API_URL', { infer: true }),
        billingTimeoutMs: configService.get('BILLING_TIMEOUT_MS', { infer: true }),
        cacheSeconds: configService.get('HR_LICENCE_CACHE_SECONDS', { infer: true }),
        identityApiUrl: configService.get('IDENTITY_API_URL', { infer: true }),
        platformApiKey: configService.get('PLATFORM_API_KEY', { infer: true }),
        identityTimeoutMs: configService.get('IDENTITY_TIMEOUT_MS', { infer: true }),
        refreshSkewSeconds: configService.get('SERVICE_TOKEN_REFRESH_SKEW_SECONDS', { infer: true }),
    }),
});

// providers, after AuthGuard and PermissionGuard:
{ provide: APP_GUARD, useClass: LicenceGuard },
```

Asks `iveri-billing-api`'s `GET /platform/licences/check` whether a company's licence for **the configured product**
is live. Extracted from `hr-api`, the first product that enforced, before seven more products copied it. It needs
`@iveri/contracts` 0.92 or later, which carries `@iveri/contracts/platform`.

- **`LicenceGuard`** refuses every signed-in route of a lapsed company with a 403 whose `details` are
  `{ reason: 'licence-inactive', product }`, the product being the module's. It leaves `@Public()` routes alone (a
  public page must check `isActive` itself and answer 404, so it does not say which companies lapsed), routes marked
  **`@SkipLicence()`** (the backoffice, whose caller is Iveri's operator workspace), non-HTTP contexts and requests no
  token reached.
- **`LicenceService`** has `isEnabled()`, `isActive()`, `assertActive()` and `check(tenantId)`, which returns the
  remembered `ProductLicenceCheck` or `null`. **Seat counting stays in the product**: what a seat is (an employee not
  yet left, a specialist, a driver) is the product's own question, so it reads `check()?.seats` and counts itself.
- **It fails open and never throws on billing's behalf.** An unknown answer lets the company through and is remembered
  for at most ten seconds; a known one for `cacheSeconds`. One retry past a 401, and an answer naming another company or
  another product is refused.
- **Its own `ServiceTokenService`**, built from `platformApiKey` in Iveri's operator workspace, with its own cache. The
  product's company key can never hold `platform:licence:check`, and a different key means a different cache.
- **Its own entry point** for the reason `/service-token` has one: `@nestjs/axios` and `axios` are optional peers.

## `@iveri/nest-sdk/bff` — a browser's session, held by its backend-for-frontend

Every Iveri client gets its own BFF (`gym-web` → `gym-web-bff`); the plan is
`iveri-infra/docs/bff-plan.md`. This entry point is what a **browser** BFF shares: the browser
holds an opaque session id in an httpOnly cookie, and the access and refresh tokens live in
Redis. A phone app's BFF passes the app's bearer through and needs none of it.

```ts
// app.module.ts
imports: [
    RedisModule.forRootAsync({ inject: [ConfigService], useFactory: (c) => ({ url: c.get('REDIS_URL') }) }),
    BffSessionModule.forRootAsync({
        inject: [ConfigService],
        useFactory: (configService: ConfigService<AppEnvConfig, true>) => ({
            namespace: 'gym-web-bff',
            identityApiUrl: configService.get('IDENTITY_API_URL', { infer: true }),
            identityTimeoutMs: configService.get('IDENTITY_TIMEOUT_MS', { infer: true }),
            sessionTtlSeconds: configService.get('BFF_SESSION_TTL_SECONDS', { infer: true }),
            cookie: {
                name: configService.get('BFF_SESSION_COOKIE_NAME', { infer: true }), // __Host-gym_web in production
                secure: configService.get('BFF_SESSION_COOKIE_SECURE', { infer: true }), // false only on local http
            },
            refresh: { lockTtlMs: 10_000, waitMs: 8_000 }, // a browser waits waitMs; the refresh itself gets 30 s
            allowedOrigins: toEnvList(configService.get('CORS_ORIGINS', { infer: true })), // never empty, enforced
        }),
    }),
],
providers: [
    { provide: APP_GUARD, useClass: BffCsrfGuard }, // first: a forged request costs no Redis read
    { provide: APP_GUARD, useClass: BffSessionGuard }, // every route not @Public() needs a session
],

// auth/auth.module.ts — the routes, listed by the BFF so they are visible in it
@Module({ controllers: [BffSessionController, BffRegistrationController /* only where people register */] })
```

```ts
// main.ts: the same origins for CORS, credentials on, the CSRF header allowed
app.enableCors({ origin: allowedOrigins, credentials: true, allowedHeaders: ['content-type', BFF_CSRF_HEADER] });
app.set('trust proxy', trustedProxies); // so request.ip is the browser behind your own balancer
```

**Routes** (under the BFF's prefix; every answer is a `Principal` from `@iveri/contracts/identity`,
or the second step still needed — see [Two-factor](#two-factor-2026-12-14) — never a token):

| Route                                                  | Body                  | Answer                                                       |
| ------------------------------------------------------ | --------------------- | ------------------------------------------------------------ |
| `POST /session/sign-in`                                | `LoginBody`           | 200 principal, sets the cookie                               |
| `POST /session/register` (`BffRegistrationController`) | `RegisterShopperBody` | 201 principal, sets the cookie                               |
| `POST /session/sign-out`                               | none                  | 204, clears the cookie; 204 with no session too              |
| `GET /session/me`                                      | none                  | 200 principal read live from identity, 401 without a session |

Identity's 4xx pass through as `UpstreamRefusalException` with identity's code, message and
`details` (`details.reason` included); 5xx and timeouts are the BFF's 502 and 503.

**A client reads the reason, never the message** (2026-12-14). Identity's sentence is English, so a
sign-in form maps `details.reason` (`IdentityRefusal`: `credentials-incorrect`, `workspace-inactive`,
`account-inactive`) and the status (429 is too many attempts) to its own words; `@iveri/react-kit`'s
`signInRefusalOf` does it for every web client. The BFF's own refusals carry a reason too:

| Status | `details.reason`  | When                                                              |
| ------ | ----------------- | ----------------------------------------------------------------- |
| 503    | `identity`        | identity did not answer within `identityTimeoutMs`, or not at all |
| 502    | `identity`        | identity answered a 5xx, or a body that is not a session          |
| 503    | `session-store`   | Redis cannot say whether the session exists                       |
| 503    | `session-refresh` | the refresh of this session did not finish within `waitMs`        |

**`GET /session/me` survives identity being down while the access token is fresh**: it answers the
principal the session kept (the product APIs verify the token without identity, so the page works),
and logs a warning. Only a token that needs a refresh, which identity alone can give, makes `me` a
503, and a client must read that as "sign-in cannot be reached", **never as signed out**: a 503 is
not a 401, and the cookie and the record are kept.

**Calling a service** from a BFF handler:

```ts
const response = await firstValueFrom(
    this.httpService.get(`${gymApiUrl}/api/v1/me/bookings`, {
        headers: await this.sessionService.upstreamHeaders(request), // bearer, correlation id, X-Forwarded-For, user agent, Accept-Language
        validateStatus: () => true,
    }),
);
if (response.status === 401) {
    // Refused before its expiry: refresh once, only if that token is still the stored one, and retry.
    await this.sessionService.refreshAfterRejection(request, rejectedToken);
}
if (response.status >= 400 && response.status < 500)
    throw UpstreamRefusalException.fromResponse(response.status, response.data);
```

`BffSessionService` also has `getAccessToken(request)`, `principal(request)` (the stored one, no
identity call), `requireSession(request)` and `forwardedClient(request)`.

**A session identity has just issued is adopted, never signed in again.** Identity answers some
routes with a session of their own; accepting an invitation is one. A BFF that signed in a second
time with the password just chosen made two identity sessions for one person and had to revoke the
first. Instead:

```ts
// the BFF's own public route, e.g. POST /account/accept-invitation in hr-web-bff
acceptInvitation(@Req() request, @Res({ passthrough: true }) response, @Body() body: AcceptInvitationInputDto) {
    return this.sessionService.acceptInvitation(request, response, body); // one identity call, then the cookie
}
```

`acceptInvitation(request, response, body)` posts `AcceptInvitationBody` to identity's
`/auth/accept-invitation` and starts the session from its answer. For any other identity route that
answers with tokens, `adoptIdentitySession(request, response, authSession)` does the same with an
`AuthSession` the BFF received **from identity over its own call** (never from a request body, which
would let a browser plant a session). Both follow a sign-in's rules exactly: a new random id, the
cookie and the record with the session's lifetime, the principal in the answer and no token, and any
session the browser already had ended first. The session is narrowed again
(`narrowIdentitySession`), so an answer without a usable pair is a 502, not a session that fails at
its first refresh. No route is mounted for it: the page that accepts an invitation is one product's
(hr-web today, identity's `ACCEPT_INVITATION_URL`), so its BFF keeps the route beside its other
account screens. A password reset is not one of these routes: identity answers it with 204 and
revokes every token the person holds, so the person signs in once afterwards.

### Two-factor (2026-12-14)

A sign-in can need a second step, and a workspace can require two-factor of a person who has none.
Every BFF that lists `BffSessionController` gets both by upgrading the SDK; nothing in the BFF
changes. `BffTwoFactorService` holds it.

**`POST /session/sign-in` answers one of three shapes** (`BffSignInAnswer`); so do
`POST /session/register` and `acceptInvitation`, so neither a registration nor an invitation skips
the second factor:

| Answer                                   | Meaning                                                            |
| ---------------------------------------- | ------------------------------------------------------------------ |
| a `Principal`                            | signed in, session cookie set, as before                           |
| `{ twoFactor: { methods, expiresAt } }`  | the password was right; a code must follow. **No session yet**     |
| `{ twoFactorEnrollment: { expiresAt } }` | the workspace requires two-factor; set it up first. **No session** |

A client tells them apart by the `twoFactor` and `twoFactorEnrollment` keys. The second step:

| Route                                                      | Body                | Answer                                                                                                   |
| ---------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /session/sign-in/two-factor`                         | `{ method, code }`  | 200 principal, sets the session cookie                                                                   |
| `POST /session/sign-in/two-factor/email-code`              | `{ localeCode? }`   | 204, identity emails a code                                                                              |
| `GET /session/sign-in/two-factor-enrollment`               | none                | identity's two-factor status, under the enrollment token                                                 |
| `POST /session/sign-in/two-factor-enrollment/totp/setup`   | `{ password? }`     | `{ setupId, secret, otpauthUri, qrCodeSvg, expiresAt }`                                                  |
| `POST /session/sign-in/two-factor-enrollment/totp/confirm` | `{ setupId, code }` | 200 `{ recoveryCodes, principal }`, sets the session cookie                                              |
| `POST /session/sign-in/two-factor-enrollment/email`        | `{ password? }`     | 200 `{ recoveryCodes }`; **no session**: the person signs in again and gets a challenge offering `email` |

And the signed-in person's own settings, one to one with identity's `/auth/me/two-factor/*`, with the
session's access token (refreshed once on a 401), answered with identity's status and body:

| Route                                     | Body                 |
| ----------------------------------------- | -------------------- |
| `GET /session/two-factor`                 | none                 |
| `POST /session/two-factor/totp/setup`     | `{ password }`       |
| `POST /session/two-factor/totp/confirm`   | `{ setupId, code }`  |
| `DELETE /session/two-factor/totp`         | `{ password, code }` |
| `POST /session/two-factor/email`          | `{ password }`       |
| `DELETE /session/two-factor/email`        | `{ password, code }` |
| `POST /session/two-factor/email-code`     | `{ localeCode? }`    |
| `POST /session/two-factor/recovery-codes` | `{ password, code }` |

Every unsafe one is CSRF-checked like sign-in. Every answer that can carry a secret, a QR code or
recovery codes is `Cache-Control: no-store`, and none of those bodies is logged anywhere.

**The challenge id and the enrollment token stay in the BFF, behind a pre-session cookie.** Identity
issues them to this BFF for this browser; handing them to the page would put a sign-in credential
where any script on it can read it, which is the one thing a BFF exists to prevent, and would let a
challenge be finished from another browser. Instead:

- **`<cookie.name>_2fa`** (`__Host-hr_web_2fa` beside `__Host-hr_web`), 32 random bytes,
  `HttpOnly; SameSite=Strict; Path=/`, `Secure` as the session cookie is, and `Max-Age` as long as
  identity's challenge lasts. **Strict** because the second step is always a request from the BFF's
  own page, never a link someone follows.
- **The record** is in Redis under `<namespace>:bff:pending-sign-in:{sha256 of the id}`, living until
  identity's `expiresAt` (floored at 30 s and capped at 30 min, so a clock disagreement neither drops
  a live challenge nor keeps one for long). It names no session and opens nothing: every session
  route still answers 401 with it.
- **Single use.** The record is deleted before the session starts, and only the request that deleted
  it starts one. A second request that completed the same challenge at identity (a double click, two
  tabs, two replicas) has its fresh tokens revoked and hears 401 `two-factor-challenge-expired`.
- **A challenge ends the session the browser already had**, as a completed sign-in does: the person
  at the keyboard has said they are somebody else.
- **Identity's refusals pass through with `details.reason`.** `two-factor-code-incorrect` keeps the
  challenge for another try; `two-factor-challenge-expired` and `two-factor-attempts-exhausted`
  forget it (and clear its cookie), so the next try starts from the password. With no pending
  sign-in at all the BFF answers 401 `two-factor-challenge-expired` itself, so a client words both
  the same way; a code sent while setup is required answers 401 `two-factor-enrollment-required`.
  At the second step a wrong code is a **401 that is not the end of a session** (`details.attemptsLeft`
  beside the reason): a client must not read it as signed out. In the settings a wrong code or password
  is a 403, a wrong first authenticator code a 400, and asking for emails too fast a 409
  `two-factor-email-code-cooldown` with `details.retryAfterSeconds`.
- **A workspace that starts requiring two-factor ends password-only sessions.** Identity refuses their
  refresh with 401 `two-factor-enrollment-required`; the BFF ends the session and answers 401 with that
  reason, so a page says why rather than only showing the sign-in, and the next sign-in answers
  `twoFactorEnrollment`.
- **The shapes are identity's** (`LoginResult`, `TwoFactorMethod`, `TwoFactorMethodEnabled`,
  `RequestTwoFactorEmailCodeBody` from `@iveri/contracts/identity` 0.196.0, types only). The method list
  is kept as strings in `BFF_TWO_FACTOR_METHODS`, checked against the enum at build time, so a BFF on an
  older contracts release still loads this entry point; it needs 0.196.0 to compile against these
  types.
- Sign-out forgets a pending sign-in too.

The decisions:

- **The cookie** is `HttpOnly; SameSite=Lax; Path=/; Max-Age=<session>`, `Secure` unless turned off
  for local http, no `Domain`. Its value is 32 random bytes, base64url; anything else in it is
  treated as no cookie and never becomes a Redis key. A sign-in ends any session the browser
  already had and always mints a new id.
- **The session is absolute**: `sessionTtlSeconds` from sign-in, for the cookie and the record. A
  refresh writes with `KEEPTTL XX`, so it neither extends a session nor brings back one that was
  signed out while it ran. Keep it at or below identity's `REFRESH_TOKEN_TTL_DAYS`.
- **The store fails closed**, the opposite of the rate limiter: Redis unreachable is a 503, never
  "signed in" and never "signed out". The module refuses to start without a Redis URL.
- **Refresh is single-flight per session, in process and across replicas.** Identity rotates the
  refresh token on use and revokes every token the person holds when a spent one comes back, so
  two concurrent refreshes must never both send it. Concurrent requests in one process share a
  promise; across replicas a `SET NX PX` lock with a random token (released by a compare-and-delete
  script, only by its holder) lets one refresh while the others re-read the record. The record is
  **read again after the lock is taken**. The lock outlives the refresh, whatever `lockTtlMs` says.
  `bff-session.redis.spec.ts` sends four concurrent requests through two replicas with an expired
  token and sees one refresh; it fails with the lock disabled.
- **A refresh outlives the request that asked for it** (2026-12-24). Identity commits the rotation and
  then answers, so giving up on a slow answer left a spent token in the record, and the next attempt
  signed the person out on every device. A request waits `refresh.waitMs` and answers 503
  `session-refresh`; the refresh carries on for `refresh.identityTimeoutMs` (30 s unless set, at most
  60 s) and stores the pair. A BFF needs only the new version, no new option.
  `GET /session/me` stores the principal under the same lock, onto the record as it then is, so it cannot
  put a spent token back. **Still open**: an answer
  that never arrives, or a pair Redis cannot store, leaves the spent token as before; closing that
  needs identity to repeat an answer, which is a change to its reuse rule.
- **CSRF is an origin allowlist plus a required header** (`X-Iveri-Csrf: 1`) on every unsafe
  method, sign-in included (login CSRF). `Origin`, else the `Referer`'s origin; neither is a
  refusal. The header forces a CORS preflight that a foreign origin fails and that a form cannot
  send; it also covers a sibling subdomain, which `SameSite=Lax` treats as the same site. No token
  state, nothing for the SPA to read. `@SkipCsrf()` exists for a route no browser posts to.
- **`X-Forwarded-For` is one address, `request.ip`**, never the chain the browser sent: an
  appended client header would let a browser pick its own rate-limit bucket at identity, which
  honours it only from `TRUSTED_PROXY_CIDRS`.
- **`Accept-Language` goes along with every call**, to identity and in `upstreamHeaders`, so an
  email a request leads to is written in the reader's language even when the body names no
  `localeCode`: identity takes the body's `localeCode` first and the header's first language
  otherwise. `POST /session/register` passes the client's `localeCode` untouched; a client
  should still send it (the page's language, which can differ from the browser's), and the
  header covers one that does not. A header over 256 characters is dropped, not forwarded.
- **Its own entry point** because `@nestjs/axios` and `axios` are optional peers. It also needs
  `@iveri/contracts` 0.136.0 or later (`RegisterShopperBody`).

Tests: `pnpm test` runs the unit specs; `pnpm test:redis` starts Redis in Testcontainers for
`*.redis.spec.ts` (a real Nest app with two replicas: cookie flags, CSRF through the guard,
single-flight refresh, the lock's holder rule, an invitation adopted with no second sign-in, a
two-factor challenge turned into a session on another replica, the pre-session cookie's flags, expiry
and single use, CSRF on every new route, 503 once Redis stops).

## `outbox/` — claim, publish, retry, dead-letter

```ts
export class RideOutboxEventRepository extends OutboxEventRepository<RideOutboxEventEntity> {
    constructor(@InjectDataSource() dataSource: DataSource) {
        super(dataSource, RideOutboxEventEntity, 'taxi-ride-outbox');
    }
    // enqueue() stays here: mapping an aggregate to a row is the part that genuinely differs
}
```

**Four tables across three services had written this out identically** — `taxi-api`,
`delivery-api`, and both of `iveri-mobility-api`'s. Two of the repositories were 137 lines
differing in _two_; two of the processors were 120 lines differing only in which environment
variables they read; `nextOutboxAttemptAt` was byte-identical in three places apart from a doc
comment. That is the evidence this waited for — the second consumer was not enough to design
against, and `iveri-mobility-api`'s dispatch outbox had written down that the third would earn it.

What a service still owns:

| Stays in the service                    | Why                                                                 |
| --------------------------------------- | ------------------------------------------------------------------- |
| The `@Entity` name, indexes and `CHECK` | Per table, and the constraint's literal strings must not change     |
| `enqueue`                               | Maps a domain aggregate to a row; the only genuinely different code |
| The config values                       | Each service reads its own validated environment                    |
| `publish` and `isPermanentFailure`      | What "sent" and "hopeless" mean is the service's judgement          |

**Extending `OutboxEventEntity` changes no schema, and the acceptance test is
`migration:generate` coming back empty** — not a green unit suite. TypeORM reads inherited
`@Column` metadata exactly as it reads a declared one, so a drifted length or default is
invisible until it is asked.

The decisions carried over, each of which someone will be tempted to undo:

- **`SKIP LOCKED` and no distributed lock.** Two processes claim disjoint sets by construction,
  and a process that dies mid-batch leaves rows `processing` with an old `claimed_at` rather
  than a lease elsewhere that has to expire. A Redis lock would be a second source of truth that
  can disagree with the rows it guards, and would stop publishing whenever Redis is down. Three
  services reached this conclusion independently.
- **The claim query is also the crash-recovery path.** A row stuck past `claimTimeoutMs` is
  re-claimed, which is where at-least-once becomes visible — and why the row id is the gateway's
  idempotency key.
- **Every terminal write is constrained by the claim token.** A stale attempt whose row was
  re-claimed updates nothing and is told so by a `false` return, instead of overwriting what the
  new owner wrote.
- **A cycle already running returns 0.** Load-bearing for the e2e suites rather than an
  optimisation: a background interval landing inside a hand-driven cycle would claim nothing and
  leave the assertion reading an untouched row. Conduit shipped exactly that flake once.
- **Full jitter, not plain exponential backoff.** One outage fails every claimed row at the same
  instant; a shared deterministic delay brings them all back at the same instant too.
- **Queue depth is read at scrape time and zeroes are reported.** A pushed gauge goes stale
  exactly when the processor stops, and a vanishing series makes "drained" and "cannot read the
  table" indistinguishable — the one distinction a dead-letter alert is built on.

**A stop ends after the event in hand, and a service needs no line for it.** `stop()` in `onModuleDestroy` tells the cycle
under way to end: the event being published is finished and written down, the rest of the batch goes back untried, with
no attempt spent, and another process takes it at once. `HealthModule` waits for that before the database closes, no
longer than `stopLimitMs`. Before 0.39.0 the database closed under the cycle, the event stayed `processing` and went out
a second time after `claimTimeoutMs`. That still happens after a crash, and when a receiver takes longer than the limit,
so the row's id stays the idempotency key. A cycle driven by hand after `stop()` runs in full: the e2e suites do that to
quiet the timer.

**Four other queues in the fleet are deliberately not this**, and the distinction is worth
keeping: this is for a **durable publish intent**, not for every table something claims rows from.

| Queue                                 | Why it is excluded                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conduit-api` delivery, dispatch      | Rows carry a target URL, an attempt budget and a stored response; a rate-limit deferral costs no attempt, which has no meaning for a refetch hint |
| `iveri-billing-api` payment sessions  | Claims a payment to reconcile against a provider, with its own unknown-state handling                                                             |
| `iveri-messaging-api` delivery outbox | No status column at all — `processed_at` and `available_at` — and the retry path releases a credit reservation                                    |
| `iveri-notification-api` deliveries   | A delivery _record_, not an intent: rendered subject and body, provider reference, read receipt, `IN_FLIGHT` rather than `PROCESSING`             |

Forcing those in is how this becomes Conduit's two with four special cases bolted on, which is the
failure this extraction was held back to avoid. A fifth near-identical publish intent belongs here;
a table that merely claims rows does not.

## `socket/` — the origin check a websocket handshake does not get

```ts
const allowRequest = socketOriginAllowRequest(corsOrigins, logger);
// hand it to Socket.IO's `allowRequest`, not its `cors` option
```

**A websocket upgrade is not subject to CORS.** The origin list a service passes to
`enableCors` guards its HTTP routes and nothing else, so a gateway with no handshake check
accepts a socket from any page on the internet. Both Iveri gateways did, and it was measured
rather than inferred — a handshake carrying `Origin: http://evil.example.com` connected.

It is not exploitable while a client authenticates by presenting a bearer token it had to obtain
itself, because a foreign page cannot read the victim's. It becomes cross-site WebSocket
hijacking the day a gateway authenticates from an ambient credential such as a cookie — a change
nobody would expect to require an origin review.

**`allowRequest` is the enforcement point and `cors` is not**: that option only sets response
headers, and nothing reads them on an upgrade. The factory ships beside the predicate because
this wiring is silent when wrong in both directions — too loose and every origin connects, too
strict and every native client disappears.

Two allowances are deliberate, and both are pinned by specs:

- **No origin is allowed.** A browser always sends one, so its absence means a native app,
  another service or a test client. Refusing those takes a mobile app offline and stops nothing.
- **An empty list allows everything**, matching `enableCors` with `CORS_ORIGINS` unset. One rule
  for both surfaces beats a stricter default that holds for only one of them — a socket that
  refused everything while the HTTP routes accepted everything would read as a bug in the socket.

## `search/` — ignoring case in every script

`lower()` and `ILIKE` follow the database's locale, and in one created with `C` (the Compose stack's) they fold only
a-z: a search for "выставка" never finds "Выставка". Every search over text a person wrote goes through these instead:

```ts
query.andWhere(foldedLikeSql("m.first_name || ' ' || m.last_name", ':term'), { term: `%${escapeLike(text)}%` });
```

- `foldedLikeSql(expression, pattern)` folds both sides in SQL through ICU's root collation.
- `foldedSql(expression)` is the folded text alone. **An index serves the search only if it is built on the same
  expression**: `USING gin (lower((body) COLLATE "und-x-icu") gin_trgm_ops)`.
- `escapeLike(text)` makes `%`, `_` and a backslash text rather than pattern syntax.
- **In a `C` database a trigram index holds nothing for Cyrillic or Georgian** (`show_trgm('выставка')` is empty), so
  the answer is right and the index does not narrow it. Create a production database with a UTF-8 locale.
- Identifiers, emails and codes need none of this.

## `pagination/` — a cursor that loses no row

A list that grows while it is read is paged from its last row: the row's time, and its id to tell rows of one moment
apart. Postgres keeps that time in microseconds and a JavaScript `Date` in milliseconds, and everything written in one
transaction shares one `now()`. A cursor made from a `Date` therefore skips the rest of a bulk write without a word. So
`encodeCursor` takes the time **as Postgres printed it**:

```ts
const { entities, raw } = await query
    .addSelect('delivery.created_at::text', 'createdAtText')
    .orderBy('delivery.created_at', 'DESC')
    .addOrderBy('delivery.id', 'DESC')
    .limit(limit + 1)
    .getRawAndEntities<{ createdAtText: string }>();

encodeCursor({ timestamp: raw[index].createdAtText, id: entities[index].id });
```

and the next page compares it inside the database, where an index on `(created_at, id)` still serves:

```ts
query.andWhere('(delivery.created_at, delivery.id) < (:timestamp::timestamptz, :id::uuid)', position);
```

`decodeCursor` answers `null` for a text that is not a cursor, and still reads the ISO time of an older one, so a tab
left open over a deployment goes on. A column the service itself fills with `new Date()` holds whole milliseconds and
needs none of this.

## `validation/` — a field that may be left out and may not be null

```ts
@ApiPropertyOptional()
@IsOmittable()
@IsString()
name?: string;
```

`@IsOptional()` passes `null` as well as an absent value, so on a column that cannot hold one a
body of `{ "name": null }` clears validation, reaches the database and comes back as a 500.
`@IsOmittable()` skips the other validators only when the field is absent. **`@IsOptional()` stays
right where `null` means "clear this"**, and where the service reads the value through a `??`.

## `@iveri/nest-sdk/e2e` — one harness for every service's suite

Twelve services each carried a near-identical `global-setup.ts`, `container-holder.ts` and
`truncateAllTables`, and they had already drifted: only one kept PostGIS's `spatial_ref_sys` out
of the truncation, the lesson that cost `iveri-mobility-api` a day. Now a service's Vitest
`globalSetup` is one line:

```ts
// test/helper/global-setup.ts
import { e2eGlobalSetup } from '@iveri/nest-sdk/e2e';

import { MIGRATIONS } from '../../src/database/db-migration/index.js';

export const setup = e2eGlobalSetup({ database: 'taxi_test', migrations: MIGRATIONS, redis: true });
```

Vitest reads a global-setup file's named `setup` export as readily as a default one, and the named
form needs no lint exception in a fleet that refuses default exports.

It starts one throwaway Postgres (`E2E_POSTGIS_IMAGE` for a PostGIS service) **on the `C` locale**, so
a search that folds case by the database's locale fails in the suite, applies the
service's **real migrations** to it — never `synchronize`, which would build the schema the
migrations may have drifted from — starts a Redis when asked, and stops both when the run ends.
Each migration runs in a transaction of its own, so one building an index `CONCURRENTLY` may
declare `transaction = false`.
Workers read the URLs with `e2eDatabaseUrl()` / `e2eRedisUrl()`, which use Vitest's
`provide`/`inject` and **throw** when nothing provided them: a suite booting against whatever
`DATABASE_URL` the shell held would be running against the developer's own database.
`truncateAllTables(dataSource)` empties every table but the migration ledger and
`spatial_ref_sys`.

**Its own entry point, with optional peers** (`vitest`, `@testcontainers/postgresql`,
`@testcontainers/redis`), so a service with no e2e suite installs none of them. Redis's module is
imported only when `redis: true`.

## What is deliberately not here yet

`inbox/`, `lock/` and `http/` are in the plan and unwritten. Per the
second-consumer rule, they get written in the service that first needs them and are pushed down
here once proven by real use. Nothing is extracted in anticipation.
