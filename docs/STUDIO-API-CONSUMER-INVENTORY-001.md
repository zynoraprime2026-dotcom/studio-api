# Studio API Consumer Inventory 001

**Status:** Read-only repository inventory; partial evidence, not a complete deployment inventory  
**Prepared:** 2027-01-02  
**Canonical service repository:** `zynoraprime2026-dotcom/studio-api`  
**Related Tasveer design:** [Tasveer Security and Identity Design 001](https://github.com/zynoraprime2026-dotcom/tasveer-studio/blob/codex/tasveer-security-identity-design-001/docs/TASVEER-SECURITY-AND-IDENTITY-DESIGN-001.md)

## 1. Purpose and boundaries

This inventory identifies repositories with evidence of consuming, documenting, or potentially depending on the shared Studio API. It is intended to prevent a Tasveer security change from unintentionally breaking other products.

This is a source-repository review, not a complete production dependency map. It does not prove which versions are deployed, which environment variables are configured, whether external clients exist, or whether a repository's current README matches runtime behavior.

**No application code, database, credentials, API configuration, deployment, billing, or production behavior was changed.** No API key was used or disclosed.

## 2. Confidence definitions

- **Confirmed in repository documentation:** a README explicitly describes calls to Studio API or its routes.
- **Documented service capability:** Studio API itself documents a product-facing route, but a consuming repository has not yet been proven.
- **Candidate / unverified:** repository name or product relationship suggests possible use; no source-level call evidence was established in this pass.
- **Unknown:** requires further repository source inspection, deployment configuration, or operator confirmation.

## 3. Consumer inventory

| Repository / product | Evidence found | Routes / capabilities | Identity and ownership evidence | Confidence |
|---|---|---|---|---|
| `tasveer-studio` — Tasveer | README explicitly identifies the companion Studio API and says the Vercel serverless proxy forwards requests server-side. | `POST /v1/image/generate`; `POST /v1/content/generate`; browser calls `/api/studio`. Video rendering is explicitly not wired in the documented frontend scope. | One server-side `STUDIO_API_KEY` is attached by the proxy; no per-user Studio API identity is described. Project drafts are browser-local. | Confirmed in repository documentation |
| `portfolio-builder` — Artist Portfolio Builder | README explicitly says the app talks to Studio API for portfolio storage, image generation and public galleries. | `POST /v1/portfolios`; `GET /v1/portfolios`; `GET /v1/portfolios/{id}`; `PATCH /v1/portfolios/{id}`; artwork create/delete routes; public `GET /gallery/{id}`. | README says each visitor receives a free API key on first load, stored in localStorage; portfolios are private to the browser that created them. Public gallery is published-only and unauthenticated. | Confirmed in repository documentation |
| `studio-api` — Shared service | Service README and server landing page document the API surface. | Image, video, movie, audio, PDF, content, presets, workflows, masjid, portfolios, games, classes, media/gallery and related routes. | Developer API keys; README says key persistence depends on Postgres configuration. Service is multi-product, not Tasveer-only. | Confirmed service capabilities |
| `cinemaxAI-Studio` — CinemaxAI Studio | README describes a server-side Express proxy, AI movie direction, image generation and production features; this alone does not establish Studio API usage. | No Studio API route call was confirmed in the reviewed README excerpt. | Server-side proxy is documented, but provider and API target are unverified. | Candidate / unverified |
| `huruuf-game` — Huruuf Game | Studio API documents a Madrasa classroom service and says it supports teacher dashboards for Huruuf; repository README was not available in this pass. | Possible `/v1/classes` and `/v1/join`; direct client calls not verified. | Unknown. | Documented relationship; client integration unverified |
| `game-prototype-builder` | Repository exists in the accessible account inventory; no usable README or source evidence was obtained in this pass. | Unknown. | Unknown. | Candidate / unverified |
| `zynora-studio` | Repository exists; README fetch returned not found in this pass. | Unknown. | Unknown. | Candidate / unverified |
| `ilm-api`, `ilm-daily`, `hiwar`, `turath`, `turath-api`, `zhie` | Reviewed README material describes other APIs or local/static product behavior; no Studio API dependency was confirmed in the available excerpts. | No confirmed Studio API routes. | Unknown beyond reviewed README material. | No dependency confirmed; source search incomplete |

## 4. Shared API surface with potential product impact

The Studio API README and landing page document these service areas. Listing an endpoint here means the service advertises it; it does **not** establish a known external consumer.

| Service area | Documented route families | Consumer evidence in this inventory |
|---|---|---|
| Developer keys and usage | `/v1/developers/signup`, `/v1/health`, `/v1/usage` | Tasveer uses a server-side key; Portfolio Builder documents per-browser keys. |
| Image and content | `/v1/image/*`, `/v1/content/*) | Tasveer README confirms image and content proxying. |
| Video / movie | `/v1/video/*`, `/v1/movie/*` | No Tasveer video integration in documented frontend scope; other consumers unknown. |
| Audio and PDF | `/v1/audio/*`, `/v1/pdf/*` | No consuming repository confirmed in this pass. |
| Presets and workflows | `/v1/presets/*`, `/v1/workflows/*` | No consuming repository confirmed in this pass. |
| Portfolios and galleries | `/v1/portfolios/*`, `/gallery/:id` | Portfolio Builder README confirms. |
| Masjid services | `/v1/masjid/*) | Service documentation only; consumer repository not confirmed. |
| Games and classrooms | `/v1/games/*`, `/v1/classes/*`, `/v1/join` | Huruuf relationship is documented by service README; direct client calls not confirmed. |
| Media delivery | `/media/*`, video and movie file routes | Service docs describe public media URLs for provider fetches; consumer-specific access paths require source review. |

## 5. Compatibility and security implications

1. **Do not apply Tasveer-only identity assumptions globally.** Portfolio Builder's README describes per-browser developer keys, while Tasveer documents one server-side proxy key. A global authentication redesign must account for both patterns or explicitly migrate them.
2. **Resource ownership needs product-by-product mapping.** The Portfolio Builder README's browser-local key model is not equivalent to authenticated human accounts or workspace membership.
3. **Public gallery and provider-fetch media are distinct access cases.** A blanket private-media change could break published galleries or provider retrieval unless replacement access flows are designed and tested.
4. **Developer signup is a service-level surface.** Rate limits, abuse controls, key lifecycle, and existing clients must be considered before changing or disabling it.
5. **Shared routes are not a Tasveer-only contract.** Route renames, auth middleware changes, response-shape changes, storage changes, or global rate limits require a compatibility plan and regression tests.
6. **Documentation is not proof of runtime configuration.** README descriptions and service landing-page content can be stale; inspect deployed builds and environment settings before making operational decisions.

## 6. Evidence limitations and next read-only work

The GitHub account inventory returned 49 repositories. Several repositories are not indexed for code search, so organization-wide code search returned no reliable proof of absence. This pass directly reviewed the Studio API README/server landing page and selected consumer READMEs, rather than every source file in every repository.

Before any shared API implementation change, complete the following:

- Inspect full source in confirmed consumers (`tasveer-studio`, `portfolio-builder`) and identify every API route, request shape, credential flow, media URL, retry, and persistence behavior.
- Inspect `cinemaxAI-Studio` source and configuration to identify its actual backend/provider calls.
- Inspect Huruuf and game-related repositories for `/v1/classes`, `/v1/join`, and `/v1/games` usage.
- Search the remaining accessible repositories for the Studio API origin, `STUDIO_API_URL`, `STUDIO_API_KEY`, `x-api-key`, and route prefixes. Treat unavailable/unindexed repos as unknown, not as non-consumers.
- Obtain an operator-confirmed list of deployed Render/Vercel projects, environment variable references (names only; never values), scheduled jobs, and any external clients.
- Build route-level compatibility tests before modifying shared middleware, auth, storage, or media access.

## 7. Tasveer decision gate

Tasveer's next implementation step remains blocked on a complete enough consumer map and an approved identity design. Keep Tasveer isolated behind its own server-side adapter/proxy and avoid global Studio API auth or schema changes until shared consumers and migration paths are verified.

No authentication provider is selected for Tasveer by this document. The earlier Supabase Auth decision applies to Zynora Play only; it is not an authorization for a Tasveer Supabase project.

## 8. Approval log

- 2027-01-02: Read-only repository and documentation inventory authorized as a preparatory step.
- Not authorized: code implementation, database changes, credential rotation/revocation, provider selection/provisioning, production configuration, paid usage, deployment, PR merge, or launch.
