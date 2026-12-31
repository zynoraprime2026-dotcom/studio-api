# Studio API — architecture and security audit

**Audit date:** 2026-12-31  
**Audited baseline:** `main` at `ee14e01c90d15048e4c76cea70b574f7fc8bdae8`  
**Scope:** repository structure, server route ordering, authentication, data persistence, media lifecycle, provider execution, deployment workflow, CI and platform readiness.  
**Status:** code-level findings are evidence-based; no live Render, database, provider-secret, billing or Xano configuration was accessed.

## Executive assessment

Studio API has valuable working capabilities and should be evolved rather than replaced. It is currently a large, multi-domain Express service with media generation, workflows, portfolios, games, classroom, masjid and movie-production functionality. It is not yet ready to be treated as a production-grade shared platform for multiple products without security, isolation and worker architecture improvements.

The most urgent finding is route-order authentication bypass: several routes are registered before the global `/v1` API-key middleware. This includes a database diagnostic that reveals infrastructure details and an administrative prune endpoint capable of deleting persisted media. Shared preset write/delete routes are also registered before the auth middleware. This branch adds owner-only checks to these routes and a regression test. The changes are not deployed.

## Implemented in this audit branch

1. `GET /v1/db-check` now requires the configured `OWNER_API_KEY`.
2. `POST /v1/admin/prune` now requires the configured `OWNER_API_KEY`.
3. Custom preset creation and deletion now require the configured `OWNER_API_KEY`, because presets form a shared catalog rather than tenant-owned records.
4. `.env.example` documents the owner secret without providing a real value.
5. Smoke tests assert that valid non-owner keys are rejected for all four protected operations and that the configured owner key can access them; destructive pruning remains blocked without a live database.

The owner key must be configured as a high-entropy deployment secret before these administrative endpoints can be used. This branch does not set or rotate deployment secrets.

## Findings and recommended disposition

| Priority | Finding | Evidence / impact | Recommended action |
|---|---|---|---|
| Critical | Route-order auth bypass | `/v1/db-check`, `/v1/admin/prune`, and preset mutations were registered before the global `app.use('/v1', ...)` gate. The prune route can delete movie assets and media. | Owner-only guards added in this branch; verify CI and deploy only after explicit approval. |
| High | API keys are stored in plaintext | `developers.key` stores the full `studio_...` credential and validation queries by raw key. A database read compromise exposes usable credentials. | Design a backward-compatible hashed-key migration, dual-read transition, revocation and recovery process. Do not migrate production data without backup and approval. |
| High | In-memory usage and abuse controls | Some counters and signup throttles are process-local; multiple instances and restarts can reset or desynchronize them. | Move rate limits and atomic quota reservation to shared persistent storage. Add concurrency tests. |
| High | Heavy work shares the HTTP process | FFmpeg, TTS, image/video provider polling and workflow execution run from the same Node service. Concurrent jobs can exhaust CPU, memory, sockets or disk. | Separate API gateway from durable job queue and worker pool. Keep API responses asynchronous and expose job state. |
| High | Webhook and remote-media URL validation | User-supplied webhook/music/image/video URLs are fetched or called by the service. Prefix checks do not constitute SSRF protection and do not block all private or link-local destinations. | Centralize outbound URL validation, DNS/IP checks, redirect revalidation, strict timeouts, response-size caps and allowed schemes/hosts. Add SSRF tests before public expansion. |
| High | Media URLs are public bearer links | `/media/:id` and video delivery routes intentionally serve media without API-key checks. Anyone holding a URL may access it. | Add explicit visibility/expiry policy, unguessable identifiers, signed URLs where appropriate, and private-by-default storage for user projects. |
| High | Database fallback can hide loss of durability | Some paths fall back to memory when the database fails. This keeps parts of the service responding but can lose keys, usage or job state on restart. | Define a fail-closed policy for identity, quota and paid jobs; expose degraded state clearly and avoid accepting non-durable jobs. |
| Medium | Large monolithic server | `server.js` is approximately 5,655 lines and contains many unrelated domains. | Incrementally extract route modules, domain services, repositories and provider adapters with contract tests; avoid a big-bang rewrite. |
| Medium | Database schema lifecycle | Tables and ALTER statements are created at application startup. Schema evolution is not yet managed as a reviewed migration sequence. | Introduce versioned migrations, backup/restore checks and rollback guidance before structural schema changes. |
| Medium | Runtime dependencies and container size | The image installs Python packages and FFmpeg at build time, and runs a single Node process for all workloads. | Pin/lock Python dependencies, use a non-root runtime, add resource limits and split worker images only when measured load justifies it. |
| Medium | Observability | Readiness reports provider configuration, but there is no complete trace/job correlation, queue-depth, latency, provider-cost or failure-rate view. | Add structured logs, request/job IDs, metrics, alerts and cost attribution per product/tenant. |
| Medium | CI coverage | Existing CI runs syntax checks and tests. This branch adds a daily regression/container build and weekly high/critical dependency audit, but multi-tenant isolation, SSRF resistance, database concurrency, migration safety and provider contract behavior still need dedicated tests. | Expand CI in small steps with deterministic mocks and no paid provider calls. |
| Medium | Main branch protection is absent | GitHub reports `protected: false` for `main` and all listed branches. Direct pushes can bypass the pull-request checks. | Enable branch protection/rulesets requiring CI checks, block force-push/deletion and use reviewed pull requests for production-bound changes. |
| Medium | Repository contains generated movie files | The default branch tree includes a generated movie directory with MP4s, stills and subtitle assets. These are runtime/user artifacts, not source code. | Keep the existing open PR #25 for ignore rules. Do not delete tracked media until ownership and backup/migration are confirmed. |
| Medium | Public self-service key signup | Signup is unauthenticated and creates API keys based on an email address; a process-local limiter is the main brake. | Require verified email or an invitation/approval flow before external developer access; add durable abuse controls and key revocation. |

## Target architecture

The recommended direction is a provider-neutral shared platform with clear boundaries:

1. **Product applications** — Tasveer, Zynora Studio, Zynora Originals Studio and other explicitly approved products.
2. **Product/backend layer** — Xano remains responsible for application-specific data and business rules where it is already used.
3. **Shared request gateway** — authenticates product identity, authorizes tenant/project scopes, validates requests, applies quotas, records usage and creates durable jobs.
4. **Studio API domain services** — stable image, video, voice, document and workflow contracts.
5. **Durable job orchestration** — persistent queue, idempotency keys, retries with bounds, cancellation, deadlines and dead-letter handling.
6. **Specialized workers** — CPU-heavy FFmpeg/TTS and provider-specific execution, independently scalable from the HTTP gateway.
7. **Provider adapters** — Cloudflare, Groq, Replicate, fal and future providers behind replaceable interfaces.
8. **Storage layer** — PostgreSQL for metadata and job state; object storage for generated media; short-lived signed access where private media is required.

Xano should call the gateway or domain API through server-side credentials. Browser clients should not receive shared provider secrets or privileged service keys. Tasveer should retain its own product-level API boundary while reusing approved shared capabilities.

## Scheduled operations

The branch retains the 10-minute service/database readiness check and adds a separate scheduled maintenance workflow:

- **Every 10 minutes:** public service health and live database readiness; failed requests or unavailable database fail the run.
- **Daily at 02:30 UTC (Ghana time):** locked dependency install, syntax checks, complete test suite and production Docker build.
- **Sunday at 03:30 UTC:** npm dependency audit; high/critical findings fail the run and the JSON report is retained as a 30-day artifact.
- **Manual dispatch:** both maintenance jobs can be run on demand.

This schedule currently covers Studio API only. A true cross-product Zynora Prime ecosystem monitor needs verified health URLs for each deployed service and a least-privilege GitHub read credential for private repositories. It must not be represented as monitoring products whose deployment endpoints and access are not yet configured.

## Capacity and machine strategy

Do not simply increase the current web-service machine and run every workload there. The more durable approach is:

- **API service:** small, stateless HTTP instance; handles authentication, validation, request creation and polling.
- **Worker service:** independently sized CPU/memory service for FFmpeg, PDF and TTS.
- **Provider jobs:** asynchronous remote execution for image-to-video and other long-running AI calls.
- **Persistent storage:** object storage for media, PostgreSQL for state and metadata.
- **Queue:** durable, retry-safe queue with concurrency limits per provider and tenant.

The exact CPU/RAM size should be chosen from measured peak memory per FFmpeg job, job duration, queue depth and concurrency. The earlier 0.5 CPU / 512 MB configuration is not a verified live configuration and should not be treated as the current machine specification.

## What to preserve, expand and remove

### Preserve
- Existing image, video, voice, PDF and movie pipeline capabilities.
- Director-mode human review before expensive rendering.
- Provider fallback reporting and job durability work.
- Existing API contracts until consumers are inventoried and versioned.

### Expand
- Tenant/project identity and scoped credentials.
- Durable queue and worker separation.
- Usage accounting, idempotency, retries and cancellation.
- Private media access, lifecycle and deletion controls.
- OpenAPI contract tests, integration tests and operational dashboards.

### Remove or retire only after evidence
- Generated media from Git history/current tree, after verifying that it is not user work and backing it up.
- Duplicate or abandoned routes only after checking usage and consumers.
- Provider-specific assumptions from domain routes once adapters replace them.
- In-memory-only production fallbacks for identity, quotas and paid jobs after durable replacements exist.

Do not remove existing product domains merely because they are outside the proposed media-engine scope. First determine whether they are actively consumed by another application; then decide whether they belong in a separate service or remain as a legacy compatibility module.

## Delivery sequence

1. **Repository controls:** protect `main`, require CI, and keep production-bound changes behind reviewed pull requests.
2. **Security containment:** protect admin/diagnostic/preset mutation routes; verify regression tests.
2. **Runtime truth:** inspect Render service, disk, environment variable presence (never values), database connectivity, provider readiness and recent deployment logs.
3. **Data safety:** identify tracked media ownership, verify backups and define retention/deletion policy.
4. **Tenant and credential foundation:** design key hashing, revocation, scopes, product identities and durable quota reservation.
5. **Worker architecture:** define queue contract, worker leases, retry policy, idempotency, cancellation and per-provider concurrency.
6. **Storage:** introduce object storage and signed/private media delivery with migration and rollback plans.
7. **Xano/Tasveer integration:** build a narrowly scoped integration and verify request/response contracts end-to-end.
8. **Operational maturity:** dashboards, alerts, load tests, disaster recovery and cost attribution.
9. **Product expansion:** add other Zynora consumers only after the shared platform passes its reliability and isolation gates.

## Approval and verification boundary

This audit branch is not a production deployment. No Render machine, production database, provider credentials, billing plan, Xano workspace or production media was changed. The existing open PR #25 is separate and remains unmerged. Production deployment, destructive data cleanup, database migrations, credential rotation and paid infrastructure changes require explicit approval after evidence and rollback plans are available.
