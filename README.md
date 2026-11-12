# Studio API

AI content creation service — image generation, video rendering (Ken Burns style MP4), and content scaffolding (shorts scripts, lessons, social posts). Companion to the Ilm API.

## Endpoints

| Method | Path | Auth | What it does |
|---|---|---|---|
| POST | /v1/developers/signup | none | `{email}` -> API key |
| GET | /v1/health | key | service status |
| POST | /v1/image/generate | key | `{prompt, width, height}` -> image URL (free provider) |
| POST | /v1/video/render | key | `{scenes:[{image?, text?, duration?}], width}` -> job id |
| GET | /v1/video/status/:id | key | render progress |
| GET | /v1/video/file/:id | key | download finished MP4 |
| POST | /v1/content/generate | key | `{type, topic}` -> shorts script / lesson outline / social posts |

All /v1 routes (except signup) need header: `x-api-key: <key>`

## Video example

1. `POST /v1/image/generate {"prompt":"sunrise over a mosque in West Africa","width":1080,"height":1920}` -> `{"url": "..."}`

2. `POST /v1/video/render {"scenes":[{"image":"<url>","text":"Assalamu alaikum","duration":4},{"image":"<url2>","text":"Point one","duration":5}]}` -> `{"job_id": "..."}`

3. Poll `GET /v1/video/status/:job_id` until `status: "done"`

4. Download `GET /v1/video/file/:job_id`

## Deploy (Render, Docker)

1. Push this repo to GitHub
2. Render -> New -> Web Service -> pick repo
3. Runtime: *Docker*
4. Environment variables — see [Environment variables](#environment-variables) below, or copy `.env.example`. The one that matters most is `DATABASE_URL`.
5. Free tier works. Note: free tier sleeps after 15 min idle; first request wakes it (~30-60s).

## Environment variables

None of these are needed to boot: the service starts and serves its landing page with an empty environment. What changes is the *quality* of what it returns, and several gaps degrade silently rather than erroring. `.env.example` is the copy-paste version of this table.

| Variable | Required | Behaviour without it |
|---|---|---|
| `PORT` | no | defaults to `5000` |
| `WORK_DIR` | no | defaults to a temp directory. The Dockerfile sets `/data`; mount it to survive restarts |
| `DATABASE_URL` | **strongly recommended** | Postgres connection string. Without it developer keys are memory-only (every restart invalidates them), usage counters reset, and the `movie_assets` mirror is unavailable — so renders are lost when an ephemeral disk is recycled |
| `PUBLIC_BASE_URL` | recommended | used to build `/media/:id` URLs in responses; without it URLs are derived from the request host |
| `GROQ_API_KEY` | for LLM features | `/v1/content/generate`, `/v1/movie/script` and the movie orchestrator return `503 Script generation needs GROQ_API_KEY configured on the server`. Everything else keeps working |
| `GROQ_MODEL` | no | defaults to `openai/gpt-oss-120b` |
| `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` | recommended | image generation silently falls back to Pollinations (free, no key, but rate-limited to roughly 1 image per 45s per IP) |
| `CLOUDFLARE_IMAGE_MODEL` | no | defaults to `@cf/black-forest-labs/flux-1-schnell` |
| `FAL_KEY` / `REPLICATE_API_TOKEN` | for real image-to-video | scene animation silently degrades to a Ken Burns pan/zoom on the still image. No error is raised, so check `clipSource` in the movie response if the motion looks synthetic |
| `I2V_MODEL` | no | pins one model instead of the default provider order `kling` → `hailuo` → `wan` |
| `ILM_API_URL` | no | defaults to `https://ilm-api.vercel.app` |
| `ILM_API_KEY` | only if the Ilm API requires a key | prayer-time lookups go out unauthenticated |
| `FREE_MONTHLY_LIMIT` | no | `100` metered operations per key per month |
| `MOVIE_USAGE_COST` | no | `20` credits per movie |
| `MOVIE_DAILY_LIMIT` | no | `3` movies (and dubs) per day |
| `MOVIE_MAX_SCENES` | no | `12` scenes per movie |
| `MOVIE_DRAFT_DAILY_LIMIT` | no | `30` shot lists per key per day |
| `MOVIE_DRAFT_TTL_HOURS` | no | `168` — how long an unrendered draft survives |
| `MOVIE_DRAFT_COST` / `MOVIE_RESHOOT_COST` | no | `1` use each |
| `MOVIE_ASSET_MAX_BYTES` | no | `67108864` (64MB) per mirrored asset |
| `DUB_USAGE_COST` | no | `10` credits per dub |
| `SIGNUP_RATE_LIMIT` | no | `5` signups per client address per window |
| `SIGNUP_RATE_WINDOW_MS` | no | `3600000` (1 hour) throttle window for signups |
| `JWT_SECRET` | unused | ignored by this service |

Because most providers fail *down* rather than throwing, a deployment can look healthy while quietly serving lower-quality output. `GET /v1/health` (with a key) reports what is actually configured and lists every degradation in words:

```json
{
  "status": "ok",
  "service": "studio-api",
  "uptime_seconds": 812,
  "providers": {
    "image": "pollinations",
    "image_model": null,
    "image_to_video": [],
    "llm": false,
    "database": false,
    "public_base_url": null,
    "degraded": [
      "image: Cloudflare Workers AI not configured, using the rate-limited Pollinations fallback",
      "image_to_video: no Replicate/fal key, scene animation falls back to Ken Burns",
      "llm: content generation and the movie orchestrator return 503",
      "database: developer keys are memory-only and movie assets are not mirrored"
    ]
  }
}
```

`degraded` being empty means a fully configured deployment. The endpoint never echoes key values, only readiness. You can also still compare `clipSource` on movie scenes and `provider` on image responses when checking a specific render.

## Tests

```bash
npm install
npm test
```

The suite is 17 assertions in two files. `tests/lib.test.js` unit-tests the two extracted modules (`lib/readiness.js` and `lib/ratelimit.js`) without booting anything. `tests/smoke.test.js` boots the real server on a throwaway port with no database and no API keys, then asserts the auth gate (`/v1/health`, `/v1/image/generate` and unknown `/v1/*` routes reject unauthenticated calls), the signup flow (invalid email → 400, valid email → a `studio_<48 hex>` key that unlocks `/v1/health`), the health readiness payload (degradations named, no key material echoed), image validation (missing prompt → 400 without spending a provider call), the usage counter shape, and the signup throttle (its own instance with a limit of 2, so 429 is deterministic and no key is minted). It uses the built-in `node:test` runner, so there are no test dependencies and no network calls.

## Notes

- Image generation runs on Cloudflare Workers AI (`flux-1-schnell` by default) when `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_API_TOKEN` are set, and falls back to Pollinations (free, no key, rate-limited) otherwise.
- Videos are stored in `/data` (container disk). On free Render tier, disk is ephemeral — the Postgres asset mirror restores movies after a restart when `DATABASE_URL` is set; otherwise download promptly.
- Developer keys match the Ilm API signup pattern, but keys are per-service (studio_... vs ilm_...)

## AI Movie orchestrator

`POST /v1/movie/create` chains the API's own capabilities into one pipeline:
script (Groq LLM) → scene images (Pollinations) → animation (real image-to-video
via Replicate/fal, with a Ken Burns fallback) → narration (edge-tts) → subtitles
(WebVTT, timed to narration) → ffmpeg assembly into one MP4 with a soft
subtitle track.

```json
{
  "title": "The Scribe of Timbuktu",
  "story": "A scribe protects ancient manuscripts...",
  "style": "warm golden hour, cinematic",
  "scenes": null,
  "narratorVoice": "en-US-GuyNeural",
  "language": "English",
  "aspectRatio": "9:16",
  "webhook": "https://example.com/movie-done"
}
```

| Field | Notes |
|---|---|
| `title` | required |
| `story` | required unless `scenes` is given; auto-split into scenes by the LLM |
| `scenes` | optional array of `{id?, visualPrompt?, narrationText?, image?}` — skips the script step |
| `style` | global visual style appended to every scene prompt |
| `narratorVoice` | edge-tts voice id (e.g. `ar-SA-HamedNeural`); derived from `language` if omitted |
| `language` | narration language for the LLM (and subtitle track tag) |
| `aspectRatio` | `9:16` (default, Shorts) or `16:9` |
| `musicMood` | `ambient` \| `nasheed` \| `dramatic` \| `calm` \| `upbeat` \| `none`; plays a royalty-free bed synthesized on first use at `<WORK_DIR>/movies/assets/music/<mood>.mp3` (generated at runtime, not committed — drop any royalty-free file at that path to replace it), ducked under narration |
| `musicUrl` | optional; https audio file looped as a music bed, automatically ducked under narration (`musicVolume` 0.05-1, default 0.3). Overrides `musicMood` |
| `continuity` | default `chained`: every scene after the first opens on the **last frame of the previous clip**, so the film flows instead of cutting between unrelated shots. `independent` keeps each shot starting on its own still. Reported back per scene as `startsFrom` (`previous_clip` \| `scene_image`) |
| `crossfade` | default `true`; 0.5s crossfades between scenes (video and audio), subtitle timings adjust automatically |
| `titleCard` | optional; adds a 2.5s opening card with the movie title |
| `burnSubtitles` | optional; burns captions into the picture for players that ignore soft subtitle tracks (WhatsApp). Latin scripts only — use soft subs + VTT for Arabic |

Scene stills and continuity frames are handed to the video provider as **public**
`/media/<id>` URLs, because Replicate/fal fetch them without headers and the
`/v1/...` routes require `x-api-key`. Set `PUBLIC_BASE_URL` when the service sits
behind a proxy so those URLs resolve to the public host. Each scene reports
`clipSource` (the winning `provider:model`, `ken_burns`, or `restored`) and
`clipError` when real motion failed, and a film that got no provider motion at
all also carries a movie-level `motionNote`.
| `webhook` | optional; POSTs `movie.completed` / `movie.failed` with the final payload |

Responses: `202 {movie_id, status_url, ...}` — poll `GET /v1/movie/:id` until
`status: "done"`, then `GET /v1/movie/:id/file`. When done the poll returns
`{videoUrl, duration, scenes:[{id, imageUrl, clipUrl, narration, narrationUrl,
visualPrompt, clipSource, duration, contentGuard}]}`.

### Director mode: approve the shots before you pay for them

`POST /v1/movie/create` will take a bare `story` and render it sight unseen, which
is how a five minute wait turns into a film nobody asked for. The two-step path
costs the same and lets a human fix the shots first:

```bash
# 1. prompt -> shot list. 1 use. Groq only: no Replicate, no images, no TTS.
curl -s -X POST $API/v1/movie/draft -H "x-api-key: $KEY" -H 'Content-Type: application/json' \
  -d '{"prompt":"A boy in Mombasa finds a brass compass that points at the truth","scenes":5,"aspectRatio":"16:9"}'
# -> { draft_id, title, logline, style_bible, scenes:[{id, shot, visualPrompt, narrationText, duration}],
#      suggested:{aspectRatio, narratorVoice, musicMood, titleCard, burnSubtitles, crossfade, continuity}, notes:[...] }

# 2. render the approved list. Same 20 uses as a normal movie. Pass the caller's
#    edited scenes; everything else falls back to the draft's `suggested` block.
curl -s -X POST $API/v1/movie/create -H "x-api-key: $KEY" -H 'Content-Type: application/json' \
  -d '{"draft_id":"drf_...","scenes":[{"visualPrompt":"...","narrationText":"...","duration":5}]}'
```

`notes` is where the draft admits its own problems ("scene 4 narration is 34
words; a 5s shot holds about 12"). Drafts live in `movie_drafts`, are consumed by
a successful create, and expire after `MOVIE_DRAFT_TTL_HOURS` (default 168).
`lockedLook: true` skips still generation and requires an `image` URL on every
scene, for films whose stills you authored yourself.

After a film exists, `GET /v1/movie/:id/suggestions` turns what the pipeline
recorded (`clipError`, `imageError`, a missing `startsFrom`, a Ken Burns
fallback, narration overrunning its shot, a stale cut) into ordered items that
each carry `action: {method, path, body}`. In-progress films return an empty list:
advice on a film that is still moving is noise. `POST /v1/movie/:id/re-shoot
{scene}` acts on one item, and marks the existing cut stale until you call
`assemble` again.

Other routes: `GET /v1/movie/status/:jobId` (spec-shaped job status:
`{jobId, state: queued|rendering|done|failed, progress: {currentScene,
totalScenes, step: script|images|animate|narration|subtitles|assembly}, videoUrl,
scenes, error}`), `GET /v1/movie/list`, `GET /v1/movie/:id/subtitles` (WebVTT),
`GET /v1/movie/:id/scenes/:idx/{image|clip|narration}` (per-scene assets,
preserved even if assembly fails — status becomes `partial` with the error),
`POST /v1/movie/script` (storyboard preview, 1 use — review/edit the LLM's
scenes before paying for the full 20-use render),
`POST /v1/movie/:id/assemble` (re-assemble a partial/failed/done movie from its
preserved assets with new options — music, title card, burned subs — no
regeneration, 1 use),
`POST /v1/movie/draft` (director mode: prompt -> editable shot list, 1 use, no
provider spend),
`POST /v1/movie/:id/re-shoot` (`{scene}` re-does one shot from the movie's own
render options, 1 use), `GET /v1/movie/:id/suggestions` (free, rule-based, every
item carries the call that fixes it), `DELETE /v1/movie/:id` (frees the persistent disk), and
`POST /v1/movie/:id/dub` — re-narrate a finished movie in another language
(Arabic, French, Spanish, German, Swahili, English; 10 uses): narration is
translated by the LLM (or pass explicit `scenes:[{narrationText}]` lines to
skip it), re-spoken with a language-appropriate edge-tts voice, and re-assembled
with subtitles in the new language. Dubs reuse the source movie's scene clips
(no re-generation), keep its music bed, and appear as a new owned movie.
Dubs share the 3/day creation limit; `DUB_USAGE_COST` env (default 10)
controls the charge.

Durability: every generated asset (scene image, clip, narration, final.mp4,
subtitles.vtt) is mirrored into Postgres (`movie_assets` table, capped by
`MOVIE_ASSET_MAX_BYTES`, default 64MB/asset) and transparently restored to
disk on demand — GET /file, /subtitles, /scenes/:i/:asset, assembly retries
and boot resume all serve from the mirror after a restart, even without a
persistent disk (free tiers). Deleting a movie removes its mirrored assets.

Pipeline guarantees: movies render one at a time through a sequential background
worker (the rest queue); scene images retry 3 times (5s apart, honoring
Pollinations retry-after); a fixed character/setting block is extracted from the
story and prepended to every scene prompt with a matching fixed seed for visual
consistency; narration is capped at 120 words per scene and 12 scenes per movie;
job state persists to the database at every step and unfinished movies are
re-queued on boot (already-generated scene assets are reused, never
re-generated).

Rules:

- `x-api-key` required (401 otherwise); movies are owned by the creating key,
  other keys get a uniform 404
- the call counts as **20 uses** against the monthly free limit
- **3 movie creations per key per day** (429 over)
- scenes process in sequence; each step retries on failure (Pollinations
  rate-limit retry-after is honored, up to 4 tries)
- content guard: prompts depicting prophets, companions, angels, God or other
  sacred figures are refused and replaced with silhouette visuals
- if ffmpeg assembly fails, per-scene assets are kept and returned with the error

New optional env vars: `MOVIE_USAGE_COST` (default 20), `MOVIE_DAILY_LIMIT`
(default 3), `MOVIE_MAX_SCENES` (default 12). Reuses existing `GROQ_API_KEY`
(script step; not needed when `scenes` is supplied) and `REPLICATE_API_TOKEN` /
`FAL_KEY` (true-motion clips; without them the pipeline falls back to Ken Burns
motion rendered locally with ffmpeg).

Render notes: ffmpeg is already in the Docker image. Mount a **persistent disk
at `/data`** (the `WORK_DIR`) so finished movies and scene assets survive
deploys and restarts. Subtitles are muxed as a soft `mov_text` track (no libass
needed); the same subtitles are downloadable as WebVTT. Assembly uses
memory-lean encode flags and is safe on the free 512MB tier.

## Renders that outlive the container

`/v1/video/render` used to keep job state in memory and the MP4 on the container disk, so a
restart turned a working link into a bare 404. Now:

- job state is written through to `video_jobs` as it changes, and `status`/`file` fall back
  to that row when the process has never seen the id
- a finished render is copied into the media store, and `/v1/video/file/:id` redirects to
  `/media/:mediaId` when the disk copy is gone
- failures answer with why they happened: `409` still rendering (with progress), `409` with
  the render error, `410` finished-but-not-kept (a render over 45 MB), `404` truly unknown

`/v1/health` is public now, so monitoring can reach it and a 401 is never mistaken for down.

## Frame shape

`aspect` names the shape: `9:16`/`vertical`/`shorts`/`tiktok` (1080×1920, the default),
`16:9`/`wide`/`youtube` (1280×720), `1:1`/`square` (1080×1080), `4:5`/`feed`/`instagram`
(1080×1350). Explicit `width`+`height` still wins, evened for H.264 and clamped to
256–1920. Unknown names are refused with the list of valid ones.
