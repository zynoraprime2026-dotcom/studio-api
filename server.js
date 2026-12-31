// AI Studio API — image generation, video rendering, content creation.
// Companion to the Ilm API. Deployed as a Docker web service (needs ffmpeg).

const express = require('express');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const execFileAsync = promisify(execFile);
const { createSlidingWindowLimiter, clientAddress } = require('./lib/ratelimit');
const { buildReadiness } = require('./lib/readiness');
const { resolveRenderSize, RENDER_SIZES } = require('./lib/sizes');
const { normalizeContinuity, chainPlan, lastFrameArgs, isAllFallback } = require('./lib/continuity');
const { clampDuration, normalizeDraft, narrationWordBudget, buildSuggestions } = require('./lib/director');

const app = express();
app.use(express.json({ limit: '2mb' }));

// CORS: the API is public with key auth; allow browser clients on any origin
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-api-key,Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const PORT = process.env.PORT || 5000;
const WORK_DIR = process.env.WORK_DIR || path.join(os.tmpdir(), 'studio-api');
const VIDEOS_DIR = path.join(WORK_DIR, 'videos');
fs.mkdirSync(VIDEOS_DIR, { recursive: true });

// ---------- landing page (no auth) ----------
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Studio API</title><style>
body{font-family:system-ui,sans-serif;background:#0E2A2B;color:#F3ECDA;max-width:720px;margin:0 auto;padding:32px 20px;line-height:1.6}
h1{color:#C9A96A;margin-bottom:4px} p.sub{color:#8FB3B0;margin-top:0}
table{width:100%;border-collapse:collapse;margin:16px 0} th,td{text-align:left;padding:10px;border-bottom:1px solid #1E4344}
code{background:#1E4344;padding:2px 8px;border-radius:4px;color:#C9A96A}
a{color:#C9A96A} .ok{color:#7BC47F;font-weight:bold}
</style></head><body>
<h1>Studio API</h1>
<p class="sub">AI content creation service — images, video, scripts. Companion to the <a href="https://ilm-api.vercel.app">Ilm API</a>.</p>
<p>Status: <span class="ok">Live</span></p>
<h3 style="color:#C9A96A;margin:22px 0 6px">CREATE</h3>
<table>
<tr><th>Flow</th><th>Endpoint</th><th>What it does</th></tr>
<tr><td>Text &rarr; Image</td><td><code>POST /v1/image/generate</code></td><td>AI image from a prompt</td></tr>
<tr><td>Text &rarr; Content</td><td><code>POST /v1/content/generate</code></td><td>Shorts scripts, lessons, posts</td></tr>
<tr><td>Text &rarr; Speech</td><td><code>POST /v1/audio/speak</code></td><td>Natural voice MP3, 300+ voices (en, ar and more), rate control</td></tr>
<tr><td>Text &rarr; PDF</td><td><code>POST /v1/pdf/generate</code></td><td>Lesson PDFs with vocalized Arabic + grammar sections</td></tr>
<tr><td>Prompt Presets</td><td><code>/v1/presets</code></td><td>Versioned style + scene presets for consistent generations</td></tr>
<tr><td>Text &rarr; Video</td><td><code>POST /v1/video/render</code></td><td>Scene-based MP4, Shorts or widescreen, narration voice per scene, auto-subtitles, webhook callback when done</td></tr>
<tr><td>Image &rarr; Video</td><td><code>POST /v1/video/from-image</code></td><td>Ken Burns zoom &amp; pan effects (zoom_in, zoom_out, pan_left, pan_right, static), caption overlay</td></tr>
<tr><td>Real Motion Video</td><td><code>POST /v1/video/image-to-video</code></td><td>True AI footage where subjects move — Kling / Hailuo / Wan via your Replicate or fal.ai key. Styles: <code>GET /v1/video/styles</code></td></tr>
<tr><td>Multi-step Workflows</td><td><code>POST /v1/workflows</code></td><td>Chain steps (image &rarr; speech &rarr; animate); later steps reuse earlier outputs via <code>{{s1.url}}</code></td></tr>
<tr><td>Masjid Answer Service</td><td><code>/v1/masjid/*</code></td><td>Mosque communities: register a mosque, store announcements, AI answers with live prayer times &mdash; <a href="/masjid">full masjid docs</a></td></tr>
<tr><td>Portfolio Service</td><td><code>/v1/portfolios</code></td><td>Artist portfolios with AI-generated or uploaded artworks; publish to a shareable gallery</td></tr>
<tr><td>Game Logic Service</td><td><code>/v1/games</code></td><td>Branching narrative projects: scenes, player choices, AI scene art, story maps</td></tr>
<tr><td>Madrasa Classroom</td><td><code>/v1/classes</code></td><td>Teacher dashboards for the Huruuf game: classes, student rosters, per-letter progress reports</td></tr>
</table>
<h3 style="color:#C9A96A;margin:22px 0 6px">MANAGE RENDERS</h3>
<table>
<tr><th>Method</th><th>Endpoint</th><th>What it does</th></tr>
<tr><td>GET</td><td><code>/v1/video/status/:id</code></td><td>Render progress</td></tr>
<tr><td>GET</td><td><code>/v1/video/file/:id</code></td><td>Download finished MP4</td></tr>
<tr><td>GET</td><td><code>/v1/video/thumbnail/:id</code></td><td>Branded cover image from a finished video</td></tr>
<tr><td>GET</td><td><code>/v1/workflows/:id</code></td><td>Workflow progress &amp; step outputs</td></tr>
<tr><td>GET</td><td><code>/v1/workflows/:id/files/:name</code></td><td>Download step output files</td></tr>
<tr><td>GET</td><td><code>/gallery/:id</code></td><td>Public portfolio gallery (no key needed, published portfolios)</td></tr>
<tr><td>GET</td><td><code>/v1/games/:id/story-map</code></td><td>Branching map with unresolved targets &amp; unreachable scenes</td></tr>
<tr><td>GET</td><td><code>/v1/classes/:id/report</code></td><td>Per-student accuracy, mastered and weak letters</td></tr>
<tr><td>POST</td><td><code>/v1/join</code></td><td>Student joins a class from the Huruuf game (class code + name)</td></tr>
</table>
<h3 style="color:#C9A96A;margin:22px 0 6px">ACCOUNT</h3>
<table>
<tr><th>Method</th><th>Endpoint</th><th>What it does</th></tr>
<tr><td>POST</td><td><code>/v1/developers/signup</code></td><td>Get an API key</td></tr>
<tr><td>GET</td><td><code>/v1/health</code></td><td>Service status (needs key)</td></tr>
<tr><td>GET</td><td><code>/v1/usage</code></td><td>Your monthly usage and limit</td></tr>
<tr><td>GET</td><td><code>/v1/openapi.json</code></td><td>Full machine-readable API documentation</td></tr>
</table>
<p>Send your key as header <code>x-api-key</code>. Full docs on <a href="https://github.com/zynoraprime2026-dotcom/studio-api">GitHub</a>.</p>
<div style="margin-top:28px;padding-top:20px;border-top:1px solid #1E4344">
<h3 style="color:#C9A96A;margin-bottom:6px">Get your API key</h3>
<p style="font-size:.85rem;color:#8FB3B0;margin-bottom:10px">Enter your email — a key is created instantly.</p>
<div style="display:flex;gap:8px;flex-wrap:wrap">
<input id="email" type="email" placeholder="you@example.com" style="flex:1;min-width:180px;padding:11px;border-radius:10px;border:1px solid #2A5556;background:#0E2A2B;color:#F3ECDA;font-size:.95rem">
<button onclick="signup()" style="padding:11px 18px;border:none;border-radius:10px;background:#C9A96A;color:#0E2A2B;font-weight:700;font-size:.95rem;cursor:pointer">Sign up</button>
</div>
<div id="keybox" style="display:none;margin-top:14px;background:#1E4344;border-radius:10px;padding:14px">
<div style="font-size:.8rem;color:#8FB3B0;margin-bottom:6px">Your API key (copy it now, keep it safe):</div>
<div id="keyout" style="font-family:monospace;color:#C9A96A;word-break:break-all"></div>
</div>
<div id="err" style="display:none;margin-top:10px;color:#E57373;font-size:.85rem"></div>
</div>
<script>
async function signup(){
  var em = document.getElementById('email').value.trim();
  if(!em){ return; }
  document.getElementById('err').style.display='none';
  try {
    var r = await fetch('/v1/developers/signup', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:em})});
    var d = await r.json();
    if(d.key){ document.getElementById('keybox').style.display='block'; document.getElementById('keyout').textContent = d.key; }
    else { document.getElementById('err').textContent = d.error || 'Signup failed'; document.getElementById('err').style.display='block'; }
  } catch(e){ document.getElementById('err').textContent='Could not reach the server'; document.getElementById('err').style.display='block'; }
}
</script>
</body></html>
</body></html>`);
});


// ---------- Masjid Answer service docs page (no auth) ----------
app.get('/masjid', (req, res) => {
  try { res.send(fs.readFileSync(path.join(__dirname, 'masjid-docs.html'), 'utf8')); }
  catch (e) { res.status(500).send('docs unavailable'); }
});

// ---------- optional Postgres (Supabase) for developer keys ----------
const { isFatalDbError } = require('./lib/dbhealth');
let pg = null;
if (process.env.DATABASE_URL) {
  try {
    pg = require('pg');
  } catch (e) {
    console.warn('pg not installed; developer keys will be memory-only');
  }
}

// Supabase fix: direct db.<ref>.supabase.co hosts are IPv6-only (unreachable from
// hosts without IPv6 egress, like Render), and the pooler region may not match the
// project's actual region. So: extract the project ref from the URL and probe every
// Supabase pooler region (aws-0/aws-1, ports 5432 and 443) in parallel, then
// connect through whichever answers. Falls back to the original URL last.
const POOLER_REGIONS = [
  'aws-1-eu-central-1', 'aws-0-eu-central-1',
  'aws-1-eu-west-1', 'aws-0-eu-west-1', 'aws-1-eu-west-2', 'aws-0-eu-west-2', 'aws-1-eu-west-3', 'aws-0-eu-west-3',
  'aws-1-us-east-1', 'aws-0-us-east-1', 'aws-1-us-east-2', 'aws-0-us-east-2',
  'aws-1-us-west-1', 'aws-0-us-west-1', 'aws-1-us-west-2', 'aws-0-us-west-2',
  'aws-1-ap-southeast-1', 'aws-0-ap-southeast-1', 'aws-1-ap-southeast-2', 'aws-0-ap-southeast-2',
  'aws-1-ap-northeast-1', 'aws-0-ap-northeast-1', 'aws-1-ap-south-1', 'aws-0-ap-south-1',
  'aws-1-ca-central-1', 'aws-0-ca-central-1', 'aws-1-sa-east-1', 'aws-0-sa-east-1',
];

function extractRef(raw) {
  try {
    const u = new URL(raw);
    const m = u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    if (m) return m[1];
    const um = u.username.match(/^postgres\.([a-z0-9]+)$/i);
    if (um) return um[1];
  } catch (e) {}
  return null;
}

function buildCandidates(raw) {
  const list = [];
  const ref = extractRef(raw);
  if (ref) {
    const pw = new URL(raw).password;
    for (const region of POOLER_REGIONS) list.push('postgresql://postgres.' + ref + ':' + pw + '@' + region + '.pooler.supabase.com:5432/postgres');
    for (const region of POOLER_REGIONS) list.push('postgresql://postgres.' + ref + ':' + pw + '@' + region + '.pooler.supabase.com:443/postgres');
  }
  list.push(raw); // original URL, lowest priority
  return list;
}

async function probe(cand) {
  const c = new pg.Client({ connectionString: cand, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 9000 });
  await c.connect();
  await c.end();
  return cand;
}

let pool = null;
let activeDbUrl = null;
let dbProbeErrors = [];
async function connectDb() {
  if (!pg || !process.env.DATABASE_URL) return false;
  const cands = buildCandidates(process.env.DATABASE_URL);
  const results = await Promise.allSettled(cands.map(c => probe(c)));
  let winner = null;
  dbProbeErrors = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled' && !winner) winner = r.value;
    if (r.status === 'rejected') {
      let host = '?';
      try { host = new URL(cands[i]).hostname; } catch (e) {}
      dbProbeErrors.push(host + ' -> ' + String((r.reason && (r.reason.code || r.reason.message)) || r.reason).slice(0, 80));
    }
  });
  if (winner) {
    activeDbUrl = winner;
    pool = new pg.Pool({ connectionString: winner, ssl: { rejectUnauthorized: false } });
    dbBroken = false;
    lastDbError = null;
    console.log('DB connected via:', new URL(winner).hostname, new URL(winner).port);
    return true;
  }
  dbBroken = true;
  pool = null;
  lastDbError = dbProbeErrors.slice(0, 4).join(' | ');
  console.log('DB unreachable on all ' + cands.length + ' candidates; memory mode');
  return false;
}

const memoryKeys = new Map(); // key -> { email, created_at }

async function initDb() {
  if (!pg || !process.env.DATABASE_URL) return;
  await connectDb();
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS developers (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      key TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS api_usage (
      key TEXT NOT NULL,
      month TEXT NOT NULL,
      count INT NOT NULL DEFAULT 0,
      PRIMARY KEY (key, month)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS portfolios (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      artist TEXT,
      published BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS artworks (
      id TEXT PRIMARY KEY,
      portfolio_id TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      image_url TEXT NOT NULL,
      prompt TEXT,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS video_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      progress INT DEFAULT 0,
      error TEXT,
      video_id TEXT,
      video_media_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      key TEXT,
      mime TEXT NOT NULL,
      bytes BYTEA NOT NULL,
      prompt TEXT,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS masjid_mosques (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      mosque_name TEXT NOT NULL,
      city TEXT NOT NULL,
      whatsapp_admin_phone TEXT,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS masjid_announcements (
      id TEXT PRIMARY KEY,
      mosque_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_projects (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      genre TEXT,
      description TEXT,
      start_scene TEXT,
      created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_scenes (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      narrative TEXT NOT NULL,
      choices JSONB DEFAULT '[]',
      image_url TEXT,
      prompt TEXT,
      created_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS madrasa_classes (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      code TEXT UNIQUE,
      teacher TEXT,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS madrasa_students (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS madrasa_progress (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      key TEXT NOT NULL,
      letter TEXT NOT NULL,
      correct BOOLEAN,
      created_at TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      name TEXT,
      status TEXT NOT NULL,
      steps JSONB DEFAULT '[]',
      error TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL,
      prompt TEXT NOT NULL,
      params JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ` + `
    CREATE TABLE IF NOT EXISTS movies (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      aspect_ratio TEXT,
      language TEXT,
      style TEXT,
      narrator_voice TEXT,
      duration DOUBLE PRECISION,
      scenes JSONB DEFAULT '[]',
      render JSONB,
      continuity TEXT,
      assembly_stale BOOLEAN DEFAULT FALSE,
      resume_count INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS series (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      bible TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE movies ADD COLUMN IF NOT EXISTS render JSONB;
    ALTER TABLE movies ADD COLUMN IF NOT EXISTS continuity TEXT;
    ALTER TABLE movies ADD COLUMN IF NOT EXISTS assembly_stale BOOLEAN DEFAULT FALSE;
    ALTER TABLE movies ADD COLUMN IF NOT EXISTS resume_count INT DEFAULT 0;
    ALTER TABLE series ADD COLUMN IF NOT EXISTS prompt TEXT;
    CREATE TABLE IF NOT EXISTS movie_assets (
      movie_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      idx INT NOT NULL DEFAULT 0,
      bytes BYTEA,
      created_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (movie_id, kind, idx)
    );
    CREATE TABLE IF NOT EXISTS movie_drafts (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      prompt TEXT NOT NULL,
      draft JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Moving off a database that is about to expire: copy it in once, at boot,
  // after the schema exists. Idempotent, and it never writes to the source.
  if (process.env.MIGRATE_FROM) {
    try {
      const { copyDatabase } = require('./lib/copy-db');
      const result = await copyDatabase({ pool, sourceUrl: process.env.MIGRATE_FROM });
      console.log('[db-copy] finished: ' + JSON.stringify(result));
    } catch (e) {
      console.error('[db-copy] failed, nothing was dropped:', e.message);
    }
  }
}

async function saveDeveloperKey(email, key) {
  if (!pool) return;
  await pool.query('INSERT INTO developers (email, key) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET key = $2', [email, key]);
}

async function isValidKey(key) {
  if (!key) return false;
  if (memoryKeys.has(key)) return true;
  if (pool) {
    const r = await pool.query('SELECT 1 FROM developers WHERE key = $1', [key]);
    return r.rowCount > 0;
  }
  return false;
}

// ---------- usage metering (free tier) ----------
const FREE_MONTHLY_LIMIT = parseInt(process.env.FREE_MONTHLY_LIMIT) || 2000;
const memoryUsage = new Map(); // key -> { month, count }
function currentMonth() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }

let lastDbError = null;
let dbBroken = false; // flips true after a failed query; usage falls back to memory

function memUsage(key, month) {
  const u = memoryUsage.get(key);
  return u && u.month === month ? u.count : 0;
}

async function getUsage(key) {
  const month = currentMonth();
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT count FROM api_usage WHERE key = $1 AND month = $2', [key, month]);
      return { month, used: r.rowCount ? parseInt(r.rows[0].count) : 0, mode: 'database' };
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; console.error('usage read failed, falling back to memory:', e.message); }
  }
  return { month, used: memUsage(key, month), mode: dbBroken ? 'memory' : 'memory' };
}

async function incrUsage(key) {
  const month = currentMonth();
  if (pool && !dbBroken) {
    try {
      await pool.query('INSERT INTO api_usage (key, month, count) VALUES ($1, $2, 1) ON CONFLICT (key, month) DO UPDATE SET count = api_usage.count + 1', [key, month]);
      return;
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; console.error('usage incr failed, falling back to memory:', e.message); }
  }
  const u = memoryUsage.get(key);
  memoryUsage.set(key, u && u.month === month ? { month, count: u.count + 1 } : { month, count: 1 });
}

// diagnostic: shows whether the DB connection is healthy
app.get('/v1/db-check', async (req, res) => {
  // This diagnostic exposes infrastructure details; keep it owner-only.
  if (!isOwnerKey(req.headers['x-api-key'])) return res.status(403).json({ error: 'Owner API key required' });
  if (!pool) await connectDb(); // self-heal: re-probe candidates if connection was lost at boot
  const out = { db_configured: !!pool, active_host: activeDbUrl ? new URL(activeDbUrl).hostname + ':' + new URL(activeDbUrl).port : null, probe_errors: dbProbeErrors.slice(0, 8), last_error: lastDbError ? String(lastDbError).slice(0, 300) : null, live: null };
  if (pool) {
    try {
      const r = await pool.query('SELECT 1 AS ok');
      out.live = r.rows[0].ok === 1 ? 'connected' : 'unexpected';
      const t = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
      out.tables = t.rows.map(x => x.table_name);
    } catch (e) {
      out.live = 'failed';
      out.last_error = String(e.message).slice(0, 300);
      out.error_dump = JSON.stringify({ name: e.name, code: e.code, errno: e.errno, syscall: e.syscall, hostname: e.hostname, detail: e.detail, hint: e.hint, stack: String(e.stack || '').split('\n').slice(0, 3) }).slice(0, 900);
    }
  }
  res.json(out);
});


// POST /v1/admin/prune -> reclaim database space (the 1GB ceiling is real)
// Films keep their newest cuts in Postgres so a restart can still serve them.
// Older binaries are what fill the project, so this drops them oldest-first,
// reports what it freed, and refuses to run without a real connection.
app.post('/v1/admin/prune', async (req, res) => {
  // This endpoint deletes persisted media. Never expose it before the global auth gate.
  if (!isOwnerKey(req.headers['x-api-key'])) return res.status(403).json({ error: 'Owner API key required' });
  if (!pool || dbBroken) return res.status(503).json({ error: 'no database connection to prune' });
  const b = req.body || {};
  const dryRun = b.dry_run === true || b.dryRun === true;
  const keepMovies = Math.min(50, Math.max(0, Number.isFinite(Number(b.keep_movies)) ? Number(b.keep_movies) : 3));
  const keepDays = Math.min(365, Math.max(0, Number.isFinite(Number(b.keep_days)) ? Number(b.keep_days) : 7));
  try {
    const sizeOf = async (t) => (await pool.query('SELECT pg_total_relation_size($1) AS n', [t])).rows[0].n;
    const before = { movie_assets: Number(await sizeOf('movie_assets')), media: Number(await sizeOf('media')) };

    // newest films per key survive; the rest are prunable binaries
    const ranked = await pool.query(`
      SELECT movie_id, SUM(octet_length(bytes))::bigint AS bytes, COUNT(*)::int AS files, MAX(created_at) AS newest
      FROM movie_assets GROUP BY movie_id ORDER BY MAX(created_at) DESC`);
    const doomedMovies = ranked.rows.slice(keepMovies).map(r => r.movie_id);
    const movieBytes = ranked.rows.slice(keepMovies).reduce((n, r) => n + Number(r.bytes || 0), 0);

    const oldMedia = await pool.query(
      'SELECT COUNT(*)::int AS files, COALESCE(SUM(octet_length(bytes)),0)::bigint AS bytes FROM media WHERE created_at < NOW() - make_interval(days => $1)',
      [keepDays]);

    const plan = {
      database: activeDbUrl ? new URL(activeDbUrl).hostname : null,
      keep_movies: keepMovies,
      keep_days: keepDays,
      prunable_movies: doomedMovies.length,
      prunable_movie_bytes: movieBytes,
      prunable_media_files: oldMedia.rows[0].files,
      prunable_media_bytes: Number(oldMedia.rows[0].bytes),
      before_bytes: before.movie_assets + before.media
    };
    if (dryRun) return res.json({ dry_run: true, plan });

    // batched: a full project has barely room for a huge transaction
    for (let i = 0; i < doomedMovies.length; i += 10) {
      await pool.query('DELETE FROM movie_assets WHERE movie_id = ANY($1::text[])', [doomedMovies.slice(i, i + 10)]);
    }
    await pool.query('DELETE FROM media WHERE created_at < NOW() - make_interval(days => $1)', [keepDays]);

    // DELETE leaves the pages allocated, and a project at its ceiling cannot
    // grow its way out. Truncate hands the space back to Postgres at once.
    if (b.truncate_assets === true || b.truncateAssets === true) {
      await pool.query('TRUNCATE movie_assets');
      plan.truncated = 'movie_assets';
    }
    // and this is the only honest test of whether writes work again
    let writable = null;
    try {
      await pool.query('CREATE TABLE IF NOT EXISTS write_probe (id INT PRIMARY KEY)');
      await pool.query('INSERT INTO write_probe (id) VALUES ($1) ON CONFLICT DO NOTHING', [Date.now() % 100000]);
      await pool.query('DROP TABLE IF EXISTS write_probe');
      writable = true;
    } catch (e) { writable = 'no: ' + String(e.message).slice(0, 140); }
    try { await pool.query('VACUUM movie_assets'); await pool.query('VACUUM media'); } catch (e) { /* neon may refuse offline; deletion already frees pages */ }
    const after = { movie_assets: Number(await sizeOf('movie_assets')), media: Number(await sizeOf('media')) };
    res.json({ pruned: true, plan, writable, after_bytes: after.movie_assets + after.media, freed_bytes: Math.max(0, plan.before_bytes - (after.movie_assets + after.media)) });
  } catch (e) {
    lastDbError = e.message;
    res.status(500).json({ error: 'prune failed: ' + String(e.message).slice(0, 200) });
  }
});

// ---------- prompt/parameter presets ----------
const BUILTIN_PRESETS = [
  { id: 'abstract-gold', category: 'artist-style', name: 'abstract-gold', prompt: 'abstract modern islamic art, flowing gold and deep teal, luxurious, museum quality, high detail', params: { width: 1024, height: 1024 } },
  { id: 'arabic-calligraphy', category: 'artist-style', name: 'arabic-calligraphy', prompt: 'elegant arabic calligraphy artwork, gold ink on dark emerald background, ornate, master calligrapher style', params: { width: 1024, height: 1024 } },
  { id: 'geometric-pattern', category: 'artist-style', name: 'geometric-pattern', prompt: 'intricate islamic geometric pattern, girih tiles, gold and midnight blue, symmetrical, crisp vector-like edges', params: { width: 1024, height: 1024 } },
  { id: 'quran-short-card', category: 'scene-style', name: 'quran-short-card', prompt: 'vertical youtube short scene card, deep teal background with subtle geometric pattern, centered arabic calligraphy in gold, cinematic lighting', params: { width: 1080, height: 1920 } },
  { id: 'game-character', category: 'game-asset', name: 'game-character', prompt: 'game character concept art, full body, clean background, stylized, consistent character design sheet', params: { width: 1024, height: 1536 } },
  { id: 'game-scene-bg', category: 'game-asset', name: 'game-scene-bg', prompt: 'game scene background art, wide establishing shot, atmospheric, game-ready composition', params: { width: 1536, height: 864 } },
];
const memoryPresets = new Map(); // id -> { id, name, category, prompt, params }

async function listPresets() {
  let custom = [];
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT id, name, category, prompt, params FROM presets');
      custom = r.rows.map(x => ({ id: x.id, name: x.name, category: x.category, prompt: x.prompt, params: x.params || {} }));
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; console.error('preset list failed, memory mode:', e.message); }
  }
  if (!custom.length) custom = [...memoryPresets.values()];
  return BUILTIN_PRESETS.concat(custom);
}

async function findPreset(ref) {
  const all = await listPresets();
  return all.find(p => p.id === ref || p.name === ref) || null;
}

async function createPreset(name, category, prompt, params) {
  const id = 'p_' + crypto.randomBytes(8).toString('hex');
  if (pool && !dbBroken) {
    try {
      await pool.query('INSERT INTO presets (id, name, category, prompt, params) VALUES ($1,$2,$3,$4,$5)', [id, name, category, prompt, JSON.stringify(params || {})]);
      return { id, name, category, prompt, params: params || {} };
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; console.error('preset save failed, memory mode:', e.message); }
  }
  const p = { id, name, category, prompt, params: params || {} };
  memoryPresets.set(id, p);
  return p;
}

async function deletePreset(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('DELETE FROM presets WHERE id = $1 AND id NOT LIKE $2', [id, 'builtin%']);
      return r.rowCount > 0 || memoryPresets.delete(id);
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; }
  }
  return memoryPresets.delete(id);
}

// preset endpoints
app.get('/v1/presets', async (req, res) => {
  let all = await listPresets();
  if (req.query.category) all = all.filter(p => p.category === req.query.category);
  res.json({ presets: all, count: all.length });
});

app.post('/v1/presets', async (req, res) => {
  // Custom presets are a shared catalog, so only the configured owner may mutate it.
  if (!isOwnerKey(req.headers['x-api-key'])) return res.status(403).json({ error: 'Owner API key required' });
  const b = req.body || {};
  const name = String(b.name || '').trim().toLowerCase().replace(/\s+/g, '-');
  const prompt = String(b.prompt || '').trim();
  if (!name || !prompt) return res.status(400).json({ error: 'name and prompt are required' });
  if (BUILTIN_PRESETS.some(p => p.name === name)) return res.status(409).json({ error: 'that name is reserved by a built-in preset' });
  if ((await findPreset(name))) return res.status(409).json({ error: 'a preset with that name already exists' });
  const p = await createPreset(name, String(b.category || 'custom'), prompt.slice(0, 2000), typeof b.params === 'object' && b.params ? b.params : {});
  res.status(201).json({ message: 'preset created', preset: p });
});

app.get('/v1/presets/:ref', async (req, res) => {
  const p = await findPreset(req.params.ref);
  if (!p) return res.status(404).json({ error: 'preset not found' });
  res.json({ preset: p });
});

app.delete('/v1/presets/:ref', async (req, res) => {
  // Deleting a shared preset is an administrative action.
  if (!isOwnerKey(req.headers['x-api-key'])) return res.status(403).json({ error: 'Owner API key required' });
  const p = await findPreset(req.params.ref);
  if (!p) return res.status(404).json({ error: 'preset not found' });
  if (BUILTIN_PRESETS.some(b => b.id === p.id)) return res.status(400).json({ error: 'built-in presets cannot be deleted' });
  const ok = await deletePreset(p.id);
  res.status(ok ? 200 : 404).json(ok ? { deleted: p.id } : { error: 'delete failed' });
});

// ---------- OpenAPI documentation ----------
app.get('/v1/openapi.json', (req, res) => {
  res.json({
    openapi: '3.0.3',
    info: { title: 'Studio API', version: '1.8.0', description: 'AI media engine: images, videos with narration and subtitles, speech, lesson PDFs, prompt presets, multi-step workflows. Companion to the Ilm API. Auth: x-api-key header on every /v1 request. Free tier: metered endpoints count toward a monthly limit.' },
    servers: [{ url: 'https://studio-api-nqpm.onrender.com' }],
    components: {
      securitySchemes: { ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'Developer API key' }, OwnerApiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'Owner API key; required for administrative operations' } },

      schemas: {
        Scene: { type: 'object', properties: { image: { type: 'string', description: 'image URL for the scene' }, text: { type: 'string', description: 'text card content' }, narration: { type: 'string', description: 'spoken audio for the scene (auto-timed)' }, duration: { type: 'number' }, subtitles: { type: 'boolean' } } },
        Preset: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, category: { type: 'string' }, prompt: { type: 'string' }, params: { type: 'object' } } },
      },
    },
    paths: {
      '/v1/developers/signup': { post: { summary: 'Create an API key', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email'], properties: { email: { type: 'string' } } } } } }, responses: { '200': { description: 'key created' } } } },
      '/v1/usage': { get: { summary: 'Monthly usage and limit', responses: { '200': { description: 'ok' } } } },
      '/v1/masjid/register': { post: { summary: 'Register a mosque (returns mosqueId; owned by your API key)', responses: { '201': { description: 'created' }, '400': { description: 'mosqueName and city required' } } } },
      '/v1/masjid/announce': { post: { summary: "Store a mosque announcement (Jumu'ah times, programs, fundraisers) — owner key only", responses: { '201': { description: 'stored' }, '404': { description: 'mosque not found (or not yours)' } } } },
      '/v1/masjid/answer': { post: { summary: 'Answer a member question using Ilm API prayer times + stored announcements + LLM. Costs 2 monthly uses, max 20/hour per key', responses: { '200': { description: 'ok' }, '404': { description: 'mosque not found (or not yours)' }, '429': { description: 'rate or monthly limit' } } } },
      '/v1/admin/prune': { post: { summary: 'Owner-only destructive cleanup of old persisted media and movie assets; use dry_run first', security: [{ OwnerApiKeyAuth: [] }], requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { dry_run: { type: 'boolean', default: true }, keep_movies: { type: 'integer', minimum: 0, maximum: 50 }, keep_days: { type: 'integer', minimum: 0, maximum: 365 }, truncate_assets: { type: 'boolean', default: false } } } } } }, responses: { '200': { description: 'dry-run plan or prune result' }, '403': { description: 'owner key required' }, '503': { description: 'database unavailable' } } } },
      '/v1/db-check': { get: { summary: 'Owner-only database connection diagnostic', security: [{ OwnerApiKeyAuth: [] }], responses: { '200': { description: 'ok' } } } },
      '/v1/image/generate': { post: { summary: 'Generate an image from text (or a preset)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { prompt: { type: 'string' }, preset: { type: 'string', description: 'preset name or id; combined with prompt if both given' }, width: { type: 'integer' }, height: { type: 'integer' }, model: { type: 'string' }, seed: { type: 'integer' } } } } } }, responses: { '200': { description: 'image URL' } } } },
      '/v1/video/render': { post: { summary: 'Render a scene-based MP4 (narration, subtitles, webhook)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' }, aspect: { type: 'string', description: 'vertical/9:16 (default), square/1:1, 4:5/feed/instagram, wide/16:9, or any key of RENDER_SIZES' }, width: { type: 'number' }, height: { type: 'number' }, subtitles: { type: 'boolean' }, webhook: { type: 'string', description: 'https URL called when the render finishes or fails' }, scenes: { type: 'array', items: { '$ref': '#/components/schemas/Scene' } } } } } } }, responses: { '200': { description: 'job_id; poll /v1/video/status/:id' } } } },
      '/v1/video/image-to-video': { post: { summary: 'Real image-to-video: animate a still into true motion footage (needs provider token)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['image_url'], properties: { image_url: { type: 'string' }, style: { type: 'string', description: 'one of the keys from /v1/video/styles' }, prompt: { type: 'string' }, motion: { type: 'string' }, duration: { type: 'number', minimum: 2, maximum: 10 }, model: { type: 'string', enum: ['kling', 'hailuo', 'wan'] }, provider: { type: 'string', enum: ['replicate', 'fal'] }, webhook: { type: 'string' } } } } } }, responses: { '202': { description: 'job accepted, poll status_url' }, '503': { description: 'provider token not configured' } } } },
      '/v1/video/styles': { get: { summary: 'Available image-to-video styles and configured providers', responses: { '200': { description: 'ok' } } } },
      '/v1/video/status/{id}': { get: { summary: 'Render job status', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'status' } } } },
      '/v1/video/file/{id}': { get: { summary: 'Download finished MP4', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'video bytes' } } } },
      '/v1/video/thumbnail/{id}': { get: { summary: 'Branded cover image from a finished video', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'at', in: 'query', schema: { type: 'number' }, description: 'frame time in seconds' }, { name: 'text', in: 'query', schema: { type: 'string' }, description: 'title overlay' }], responses: { '200': { description: 'jpeg bytes' } } } },
      '/v1/audio/speak': { post: { summary: 'Text to speech MP3', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, voice: { type: 'string', description: 'e.g. en-US-GuyNeural, ar-SA-HamedNeural' }, rate: { type: 'string', description: 'e.g. +10%' } } } } } }, responses: { '200': { description: 'audio/mpeg bytes' } } } },
      '/v1/pdf/generate': { post: { summary: 'Lesson PDF with vocalized Arabic + grammar sections', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title', 'sections'], properties: { title: { type: 'string' }, subtitle: { type: 'string' }, footer: { type: 'string' }, sections: { type: 'array', items: { type: 'object', properties: { heading: { type: 'string' }, body: { type: 'string' } } } } } } } } }, responses: { '200': { description: 'application/pdf bytes' } } } },
      '/v1/presets': { get: { summary: 'List prompt presets (filter by ?category=)', responses: { '200': { description: 'ok' } } }, post: { summary: 'Owner-only: create a shared prompt preset', security: [{ OwnerApiKeyAuth: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name', 'prompt'], properties: { name: { type: 'string' }, category: { type: 'string' }, prompt: { type: 'string' }, params: { type: 'object' } } } } } }, responses: { '201': { description: 'created' } } } },
      '/v1/presets/{ref}': { get: { summary: 'Get one preset', parameters: [{ name: 'ref', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, delete: { summary: 'Owner-only: delete a custom preset', security: [{ OwnerApiKeyAuth: [] }], parameters: [{ name: 'ref', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/content/generate': { post: { summary: 'Generate shorts scripts, lessons, or social posts', responses: { '200': { description: 'ok' } } } },
      '/v1/workflows': { post: { summary: 'Run a multi-step generation workflow (image, speech, animate, content steps; outputs chain forward via {{stepId.field}})', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['steps'], properties: { name: { type: 'string' }, webhook: { type: 'string', description: 'https URL called on completion or failure' }, steps: { type: 'array', maxItems: 20, items: { type: 'object', required: ['action'], properties: { id: { type: 'string', description: 'reference id, default s1, s2... used in {{id.field}} templates' }, action: { type: 'string', enum: ['image', 'speech', 'animate', 'content'] }, params: { type: 'object', description: 'action-specific params; strings may embed {{stepId.field}} references to earlier outputs' } } } } } } } } }, responses: { '202': { description: 'workflow queued; poll /v1/workflows/{id}' } } } },
      '/v1/workflows/list': { get: { summary: 'List your recent workflows', responses: { '200': { description: 'ok' } } } },
      '/v1/portfolios': { post: { summary: 'Create an artist portfolio', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, description: { type: 'string' }, artist: { type: 'string' }, published: { type: 'boolean' } } } } } }, responses: { '201': { description: 'created' } } }, get: { summary: 'List your portfolios', responses: { '200': { description: 'ok' } } } },
      '/v1/portfolios/{id}': { get: { summary: 'Portfolio with artworks', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, patch: { summary: 'Update portfolio (publish with {"published": true})', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, delete: { summary: 'Delete portfolio and its artworks', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/portfolios/{id}/artworks': { post: { summary: 'Add artwork — supply image_url, or generate with {generate: {prompt, preset, width, height, seed}}', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '201': { description: 'created' } } } },
      '/v1/portfolios/{id}/artworks/{aid}': { delete: { summary: 'Remove an artwork', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'aid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/games': { post: { summary: 'Create a game project', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, genre: { type: 'string' }, description: { type: 'string' } } } } } }, responses: { '201': { description: 'created' } } }, get: { summary: 'List your games', responses: { '200': { description: 'ok' } } } },
      '/v1/games/{id}': { get: { summary: 'Game with all scenes', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, patch: { summary: 'Update game (set start_scene)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, delete: { summary: 'Delete game and scenes', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/games/{id}/scenes': { post: { summary: 'Add a narrative segment: title, narrative, choices [{label, target, outcome}]', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '201': { description: 'created' } } }, get: { summary: 'List scenes', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } } },
      '/v1/games/{id}/scenes/{sid}': { patch: { summary: 'Update scene narrative/choices', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, delete: { summary: 'Delete scene', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/games/{id}/scenes/{sid}/assets': { post: { summary: 'Generate scene art (prompt defaults from the scene narrative; metered)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'art generated' } } } },
      '/v1/games/{id}/story-map': { get: { summary: 'Branch graph: nodes, edges, unresolved targets, unreachable scenes', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } } },
      '/v1/classes': { post: { summary: 'Create a madrasa class (returns a 6-char join code)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, teacher: { type: 'string' } } } } } }, responses: { '201': { description: 'created' } } }, get: { summary: 'List your classes with student counts', responses: { '200': { description: 'ok' } } } },
      '/v1/classes/{id}': { get: { summary: 'Class with student roster', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, patch: { summary: 'Update class', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } }, delete: { summary: 'Delete class, roster and progress', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/classes/{id}/students': { post: { summary: 'Add a student', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '201': { description: 'created' } } } },
      '/v1/classes/{id}/students/{sid}': { delete: { summary: 'Remove a student and their progress', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'deleted' } } } },
      '/v1/join': { post: { summary: 'Student joins a class by code + name (same name rejoins same student)', responses: { '200': { description: 'joined' } } } },
      '/v1/students/{sid}/progress': { post: { summary: 'Log one quiz answer (letter, correct) - free, never metered', parameters: [{ name: 'sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '201': { description: 'logged' } } } },
      '/v1/classes/{id}/report': { get: { summary: 'Class report: per-student accuracy, mastered/weak letters, per-letter detail', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } } },
      '/v1/workflows/{id}': { get: { summary: 'Workflow status with per-step results', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } } },
      '/v1/workflows/{id}/files/{name}': { get: { summary: 'Download a step output file', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'file bytes' } } } },
    },
    security: [{ ApiKeyAuth: [] }],
  });
});

// ---------- developer signup (same pattern as Ilm API) ----------
// Key minting is deliberately unauthenticated so developers can self-serve, but an
// unbounded loop can mint keys forever. Sliding window per client address, kept in
// memory (resets on restart, which is fine for an abuse brake rather than a quota).
const SIGNUP_RATE_LIMIT = parseInt(process.env.SIGNUP_RATE_LIMIT) || 5;
const SIGNUP_RATE_WINDOW_MS = parseInt(process.env.SIGNUP_RATE_WINDOW_MS) || 60 * 60 * 1000;
const signupLimiter = createSlidingWindowLimiter({
  limit: SIGNUP_RATE_LIMIT,
  windowMs: SIGNUP_RATE_WINDOW_MS
});

app.post('/v1/developers/signup', async (req, res) => {
  const email = (req.body && req.body.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  if (signupLimiter.isLimited(clientAddress(req))) {
    return res.status(429).json({
      error: 'Too many signups from this address. Try again later or email support.',
      limit: SIGNUP_RATE_LIMIT,
      window_ms: SIGNUP_RATE_WINDOW_MS
    });
  }
  const key = 'studio_' + crypto.randomBytes(24).toString('hex');
  memoryKeys.set(key, { email, created_at: new Date().toISOString() });
  try { await saveDeveloperKey(email, key); } catch (e) { console.error('key save failed:', e.message); }
  res.json({ message: 'API key created. Include it as the x-api-key header on every /v1 request.', key, created_at: new Date().toISOString() });
});

// ---------- auth middleware ----------
const METERED = ['/v1/masjid/answer', '/v1/image/generate', '/v1/video/render', '/v1/video/from-image', '/v1/video/image-to-video', '/v1/audio/speak', '/v1/content/generate', '/v1/pdf/generate', '/v1/workflows', '/v1/portfolios', '/v1/games', '/v1/classes'];

// Liveness has to answer without a key: a monitor that needs credentials cannot tell
// "down" from "unauthorised", and this is the endpoint that reports what is degraded.
app.get('/v1/health', async (req, res) => {
  // Liveness stays available when a dependency is down, but readiness must
  // reflect a real database round-trip rather than only DATABASE_URL presence.
  let dbReady = !!pool && !dbBroken;
  if (dbReady) {
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      dbReady = false;
      lastDbError = String(e.message || e).slice(0, 300);
      if (isFatalDbError(e)) dbBroken = true;
    }
  }
  res.json({
    status: 'ok',
    service: 'studio-api',
    time: new Date().toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    providers: providerReadiness(dbReady),
    fonts: typeof hostFonts === 'function' ? hostFonts() : undefined
  });
});

app.use('/v1', async (req, res, next) => {
  const key = req.headers['x-api-key'];
  try {
    if (await isValidKey(key)) {
      req.apiKey = key;
      if (req.method === 'POST' && METERED.includes(req.originalUrl.split('?')[0])) {
        const { month, used } = await getUsage(key);
        if (used >= FREE_MONTHLY_LIMIT) {
          return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', month, limit: FREE_MONTHLY_LIMIT, used });
        }
        await incrUsage(key);
        res.setHeader('X-Usage-Limit', FREE_MONTHLY_LIMIT);
        res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - 1));
      }
      return next();
    }
  } catch (e) {
    return res.status(500).json({ error: 'Auth check failed: ' + e.message });
  }
  res.status(401).json({ error: 'Missing or invalid API key (x-api-key header)' });
});

app.get('/v1/usage', async (req, res) => {
  const { month, used } = await getUsage(req.headers['x-api-key'] || '');
  const owner = isOwnerKey(req.headers['x-api-key'] || '');
  res.json({ month, used, limit: owner ? 'unlimited (owner)' : FREE_MONTHLY_LIMIT,
    remaining: owner ? 'unlimited (owner)' : Math.max(0, FREE_MONTHLY_LIMIT - used),
    owner,
    daily: { films: owner ? 'unlimited (owner)' : MOVIE_DAILY_LIMIT, shot_lists: owner ? 'unlimited (owner)' : MOVIE_DRAFT_DAILY_LIMIT },
    movie_costs: { storyboard: MOVIE_STORYBOARD_COST, standard: MOVIE_USAGE_COST, high: MOVIE_HIGH_COST },
    draft_cost: MOVIE_DRAFT_COST });
});

// Providers fail down silently by design, so /v1/health reports readiness.
const providerReadiness = (dbReadyOverride) => buildReadiness({
  imageReady: cfReady,
  imageModel: CF_IMAGE_MODEL,
  replicateReady: !!process.env.REPLICATE_API_TOKEN,
  falReady: !!process.env.FAL_KEY,
  llmReady: !!(process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY),
  llmProviders: [process.env.GROQ_API_KEY ? 'groq' : null, process.env.GEMINI_API_KEY ? 'gemini' : null].filter(Boolean),
  dbReady: typeof dbReadyOverride === 'boolean' ? dbReadyOverride : (!!pool && !dbBroken),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || null
});

// ---------- image generation ----------
// Primary provider: Cloudflare Workers AI (set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN).
// Fallback: Pollinations (free, no key) so the service still answers without credentials.
const CF_ACCOUNT_ID = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const CF_API_TOKEN = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const CF_IMAGE_MODEL = (process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell').trim();
const cfReady = !!(CF_ACCOUNT_ID && CF_API_TOKEN);
let cfSeedAccepted = true; // flipped off the first time Cloudflare rejects the seed property
const memMedia = new Map(); // id -> { mime, bytes } (memory fallback when no DB)

function reqBase(req) {
  if (process.env.PUBLIC_BASE_URL) return String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '');
  const host = (req && req.get && req.get('host')) || ('localhost:' + PORT);
  return (String(host).indexOf('localhost') === 0 ? 'http://' : 'https://') + host;
}

// Cloudflare's model draws squares only, and Replicate needs account credit, so a poster or
// thumbnail that genuinely needs a tall or wide frame is composed here: the sharp square
// sits on a blurred, slightly darkened extension of itself. That is how a design tool builds
// a social template, and it beats stretching or cropping away the edges.
async function ffmpegRun(args) {
  try {
    await execFileAsync('ffmpeg', args, { timeout: 60000, maxBuffer: 1024 * 1024 * 10 });
  } catch (e) {
    throw new Error('ffmpeg: ' + String((e.stderr || e.message) || '').slice(-240));
  }
}

async function composeFrame(buf, w, h) {
  const os = require('os');
  const tag = crypto.randomUUID();
  const inP = path.join(os.tmpdir(), 'shape-in-' + tag + '.jpg');
  const outP = path.join(os.tmpdir(), 'shape-out-' + tag + '.jpg');
  try {
    fs.writeFileSync(inP, buf);
    await ffmpegRun([
      '-y', '-i', inP,
      '-filter_complex',
      `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},gblur=sigma=36,eq=brightness=-0.06[bg];` +
      `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`,
      '-frames:v', '1', '-q:v', '2', outP
    ]);
    const out = fs.readFileSync(outP);
    if (!out.length) throw new Error('empty frame');
    return out;
  } finally {
    try { fs.unlinkSync(inP); } catch (e) {}
    try { fs.unlinkSync(outP); } catch (e) {}
  }
}

async function mediaSave(buf, mime, prompt) {
  const id = crypto.randomUUID();
  if (pool && !dbBroken) {
    try {
      await pool.query('INSERT INTO media (id, key, mime, bytes, prompt, created_at) VALUES ($1,$2,$3,$4,$5,NOW())', [id, null, mime, buf, prompt || null]);
      return id;
    } catch (e) { console.error('media persist failed (memory fallback):', e.message); }
  }
  memMedia.set(id, { mime, bytes: buf });
  return id;
}

// Providers fetch images by URL and send no headers, so anything handed to
// them (a scene still, the last frame of a clip) has to be publicly readable.
// /v1/movie/:id/scenes/:idx/image is behind the API key and 401s for them,
// which silently pushed every scene onto the Ken Burns fallback.
async function publishImageForProvider(buf, movieBase, prompt) {
  const id = await mediaSave(buf, 'image/jpeg', prompt || null);
  const base = process.env.PUBLIC_BASE_URL ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '') : String(movieBase || '').replace(/\/+$/, '');
  return base + '/media/' + id;
}

// grabs the final frame of a rendered clip so the next scene can start there
async function lastFrameOfClip(clipPath, W, H) {
  const outPath = path.join(path.dirname(clipPath), 'lastframe-' + crypto.randomBytes(4).toString('hex') + '.jpg');
  await execFileAsync('ffmpeg', lastFrameArgs(clipPath, outPath, W, H), { timeout: 60000 });
  try {
    if (!fs.existsSync(outPath)) throw new Error('ffmpeg produced no frame');
    return fs.readFileSync(outPath);
  } finally {
    try { fs.unlinkSync(outPath); } catch (e) { /* best effort */ }
  }
}

// public media serving (no API key, outside the /v1 auth gate) — galleries embed these URLs directly
app.get('/media/:id', async (req, res) => {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT mime, bytes FROM media WHERE id = $1', [req.params.id]);
      if (r.rowCount) {
        res.set('Content-Type', r.rows[0].mime || 'image/jpeg');
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
        return res.send(r.rows[0].bytes);
      }
    } catch (e) { console.error('media get failed:', e.message); }
  }
  const m = memMedia.get(req.params.id);
  if (m) { res.set('Content-Type', m.mime); res.set('Cache-Control', 'public, max-age=31536000, immutable'); return res.send(m.bytes); }
  res.status(404).json({ error: 'media not found' });
});

// public video serving (no API key) — the browser player needs a plain URL, and the
// finished MP4 already lives in VIDEOS_DIR/<jobId>/output.mp4
app.get('/media/video/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return res.status(400).json({ error: 'invalid video id' });
  const file = path.join(VIDEOS_DIR, id, 'output.mp4');
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'video not ready' });
  const stat = fs.statSync(file);
  res.set('Content-Type', 'video/mp4');
  res.set('Cache-Control', 'public, max-age=3600');
  res.set('Accept-Ranges', 'bytes');
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (start >= stat.size) {
      res.set('Content-Range', `bytes */${stat.size}`);
      return res.status(416).end();
    }
    const stop = Math.min(end, stat.size - 1);
    res.status(206);
    res.set('Content-Range', `bytes ${start}-${stop}/${stat.size}`);
    res.set('Content-Length', String(stop - start + 1));
    return fs.createReadStream(file, { start, end: stop }).pipe(res);
  }
  res.set('Content-Length', String(stat.size));
  return fs.createReadStream(file).pipe(res);
});

// Read the real pixel size out of the returned bytes. The workflow and poster callers
// need to know the frame they actually got, not the one that was asked for.
function imageSize(buf) {
  try {
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
    }
  } catch (e) {}
  return null;
}

// Cloudflare Workers AI: returns { buf, mime, width, height }
let cfDimsAccepted = true; // flux takes width/height; some other models reject them
async function cfGenerateImage(basePrompt, seed, wantW, wantH) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${CF_IMAGE_MODEL}`;
  const seedNum = (seed !== undefined && seed !== null && seed !== '' && Number.isFinite(parseInt(seed))) ? parseInt(seed) : null;
  const wantsDims = cfDimsAccepted && wantW && wantH && (wantW !== 1024 || wantH !== 1024);
  const call = async (withSeed, withDims) => {
    const body = { prompt: String(basePrompt).slice(0, 2048), steps: 4 };
    if (withDims) { body.width = wantW; body.height = wantH; }
    if (withSeed && seedNum !== null) body.seed = seedNum;
    return fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + CF_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  };
  let resp = await call(cfSeedAccepted && seedNum !== null, wantsDims);
  // flux-1-schnell used to take a seed for cross-scene consistency and then
  // started rejecting the property outright ("/seed at '/' not allowed"), which
  // failed every scene image and left whole films `partial`. Probe once, then stop sending it.
  if (!resp.ok && resp.status === 400 && cfSeedAccepted && seedNum !== null) {
    const probe = await resp.clone().text().catch(() => '');
    if (/seed/i.test(probe)) {
      cfSeedAccepted = false;
      resp = await call(false, wantsDims);
    }
  }
  // A model that cannot honour an aspect ratio must not fail the whole picture: drop the
  // dimensions once and draw square from then on.
  if (!resp.ok && resp.status === 400 && wantsDims) {
    const probe = await resp.clone().text().catch(() => '');
    if (/width|height|dimension|size/i.test(probe)) {
      cfDimsAccepted = false;
      resp = await call(cfSeedAccepted && seedNum !== null, false);
    }
  }
  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 300); } catch (e) {}
    const err = new Error('Cloudflare Workers AI failed: ' + resp.status + ' ' + detail);
    err.status = resp.status;
    throw err;
  }
  const ct = resp.headers.get('content-type') || '';
  if (ct.indexOf('json') !== -1) {
    const data = await resp.json();
    const b64 = data.image || (data.result && data.result.image);
    if (!b64) throw new Error('Cloudflare Workers AI returned no image data');
    const out = Buffer.from(b64, 'base64');
    const dim = imageSize(out) || { width: wantW || 1024, height: wantH || 1024 };
    return { buf: out, mime: 'image/jpeg', width: dim.width, height: dim.height };
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!buf.length) throw new Error('Cloudflare Workers AI returned an empty image');
  const dim = imageSize(buf) || { width: wantW || 1024, height: wantH || 1024 };
  return { buf, mime: ct || 'image/jpeg', width: dim.width, height: dim.height };
}

// Replicate stills. Cloudflare Workers AI is the primary image provider, but its free
// daily neuron allowance runs out and then every request 429s; Replicate is already
// configured for image-to-video, so the same key can draw stills and keep the service
// useful after Cloudflare's quota is spent.
const REPLICATE_IMAGE_MODEL = (process.env.REPLICATE_IMAGE_MODEL || 'black-forest-labs/flux-schnell').trim();

function nearestAspect(width, height) {
  const ratio = width / height;
  const options = [['1:1', 1], ['3:4', 0.75], ['4:3', 1.3333], ['9:16', 0.5625], ['16:9', 1.7778], ['2:3', 0.6667], ['3:2', 1.5]];
  return options.reduce((best, cur) => (Math.abs(cur[1] - ratio) < Math.abs(best[1] - ratio) ? cur : best))[0];
}

async function replicateGenerateImage(prompt, width, height, seed) {
  const candidates = [REPLICATE_IMAGE_MODEL, 'black-forest-labs/flux-schnell', 'black-forest-labs/flux-dev']
    .filter((model, index, all) => model && all.indexOf(model) === index);
  let lastError = null;
  for (const model of candidates) {
    try {
      return await replicateImageWith({ model }, prompt, width, height, seed);
    } catch (e) {
      lastError = e;
      // A 404/422 means this model does not exist for the account; another may.
      if (e.status !== 404 && e.status !== 422) throw e;
    }
  }
  throw lastError || new Error('replicate image failed');
}

async function replicateImageWith(entry, prompt, width, height, seed) {
  const input = {
    prompt: String(prompt).slice(0, 2000),
    aspect_ratio: nearestAspect(width || 1024, height || 1024),
    output_format: 'jpg',
    num_outputs: 1,
  };
  if (seed) input.seed = Number(seed) || undefined;
  const pred = await replicateStart(entry, input);
  let current = pred;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const status = current.status;
    if (status === 'succeeded') {
      const out = Array.isArray(current.output) ? current.output[0] : current.output;
      if (!out) throw new Error('replicate returned no image');
      const img = await fetch(out);
      if (!img.ok) throw new Error('replicate image download failed ' + img.status);
      const buf = Buffer.from(await img.arrayBuffer());
      if (!buf.length) throw new Error('replicate returned an empty image');
      return { buf, mime: img.headers.get('content-type') || 'image/jpeg' };
    }
    if (status === 'failed' || status === 'canceled') {
      throw new Error('replicate image ' + status + ': ' + (current.error || 'unknown reason'));
    }
    await new Promise((r) => setTimeout(r, 1_500));
    current = await replicatePoll(current);
  }
  throw new Error('replicate image timed out');
}

// unified image generation — used by /v1/image/generate, workflows, portfolios, and games
async function generateImage(opts) {
  let basePrompt = (typeof opts.prompt === 'string') ? opts.prompt : '';
  let resolved = null;
  if (opts.preset) {
    resolved = await findPreset(String(opts.preset));
    if (!resolved) { const e = new Error('preset not found: ' + opts.preset); e.presetNotFound = true; throw e; }
    basePrompt = basePrompt ? resolved.prompt + ', ' + basePrompt : resolved.prompt;
  }
  if (!basePrompt) throw new Error('prompt or preset is required');
  const w = Math.min(Math.max(parseInt(opts.width) || (resolved && resolved.params && resolved.params.width) || 1024, 256), 1920);
  const h = Math.min(Math.max(parseInt(opts.height) || (resolved && resolved.params && resolved.params.height) || 1024, 256), 1920);
  const base = (opts.baseUrl || process.env.PUBLIC_BASE_URL || ('http://localhost:' + PORT)).replace(/\/+$/, '');
  const replicateReady = !!process.env.REPLICATE_API_TOKEN;
  // Providers fail down silently by design; the reasons travel back to the caller so a
  // failed still can be diagnosed without shell access to the host.
  const providerErrors = [];

  // The Cloudflare model in use only draws squares, so anything that needs a real frame
  // (a poster, a thumbnail, a short) goes to Replicate first, which takes an aspect ratio.
  const wantsShape = Math.abs((w / h) - 1) > 0.01;
  if (wantsShape && replicateReady) {
    try {
      const { buf, mime } = await replicateGenerateImage(basePrompt, w, h, opts.seed);
      const id = await mediaSave(buf, mime, basePrompt);
      const dim = imageSize(buf) || { width: w, height: h };
      return { url: base + '/media/' + id, prompt: basePrompt, preset: resolved ? resolved.name : null, width: dim.width, height: dim.height, provider: 'replicate', provider_errors: providerErrors };
    } catch (e) {
      console.error('replicate shaped image failed, trying cloudflare:', e.message);
      providerErrors.push({ provider: 'replicate', error: String(e.message).slice(0, 300) });
    }
  }

  // Cloudflare first when configured, but a spent quota must not end the request:
  // the error is caught and the paid provider is tried before the keyless host.
  if (cfReady) {
    try {
      const { buf, mime, width: gotW, height: gotH } = await cfGenerateImage(basePrompt, opts.seed, w, h);
      let outBuf = buf;
      let outW = gotW || w;
      let outH = gotH || h;
      if (wantsShape && (outW !== w || outH !== h)) {
        try {
          outBuf = await composeFrame(buf, w, h);
          outW = w; outH = h;
        } catch (e) {
          // A failed composition must never lose the picture: the square is still delivered.
          console.error('frame compose failed, delivering the square:', e.message);
          providerErrors.push({ provider: 'compose', error: String(e.message).slice(0, 200) });
        }
      }
      const id = await mediaSave(outBuf, 'image/jpeg', basePrompt);
      return { url: base + '/media/' + id, prompt: basePrompt, preset: resolved ? resolved.name : null, width: outW, height: outH, provider: 'cloudflare', provider_errors: providerErrors };
    } catch (e) {
      console.error('cloudflare image failed, trying the next provider:', e.message);
      providerErrors.push({ provider: 'cloudflare', error: String(e.message).slice(0, 300) });
    }
  }
  if (replicateReady) {
    try {
      const { buf, mime } = await replicateGenerateImage(basePrompt, w, h, opts.seed);
      const id = await mediaSave(buf, mime, basePrompt);
      return { url: base + '/media/' + id, prompt: basePrompt, preset: resolved ? resolved.name : null, width: w, height: h, provider: 'replicate', provider_errors: providerErrors };
    } catch (e) {
      console.error('replicate image failed, falling back to the keyless host:', e.message);
      providerErrors.push({ provider: 'replicate', error: String(e.message).slice(0, 300) });
    }
  }
  // fallback (free, no key): Pollinations URL serves the image directly
  const params = new URLSearchParams({ width: String(w), height: String(h), nologo: 'true' });
  if (opts.model) params.set('model', String(opts.model));
  if (opts.seed) params.set('seed', String(opts.seed));
  return { url: `https://image.pollinations.ai/prompt/${encodeURIComponent(basePrompt)}?${params}`, prompt: basePrompt, preset: resolved ? resolved.name : null, width: w, height: h, provider: 'pollinations', provider_errors: providerErrors };
}

app.post('/v1/image/generate', async (req, res) => {
  const { prompt, preset, width, height, model, seed } = req.body || {};
  try {
    const out = await generateImage({ prompt, preset, width, height, model, seed, baseUrl: reqBase(req) });
    res.json({ ...out, note: out.provider === 'cloudflare' ? 'Generated via Cloudflare Workers AI; URL serves the stored image' : 'URL serves the generated image directly' });
  } catch (e) {
    res.status(e.presetNotFound ? 404 : 400).json({ error: e.message });
  }
});

// ---------- video rendering ----------
// POST /v1/video/render { title?, width?, height?, fps?, scenes: [{image?, text?, duration?}] }
// Renders a Ken Burns-style MP4 from scene images (URLs) and/or text cards.
const jobs = new Map(); // id -> { status, progress, error, videoId }

/*
 * Jobs used to live only in this process, and the MP4 only on the container's disk.
 * Both are gone after a restart, which is why a link that worked yesterday answers 404
 * today with no explanation. State goes to Postgres as it changes, and a finished file is
 * copied into the media store, so /v1/video/file can find it again.
 */
async function saveJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || !pool || dbBroken) return;
  try {
    await pool.query(
      `INSERT INTO video_jobs (id, status, progress, error, video_id, video_media_id)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, progress = EXCLUDED.progress,
         error = EXCLUDED.error, video_id = EXCLUDED.video_id,
         video_media_id = COALESCE(EXCLUDED.video_media_id, video_jobs.video_media_id),
         updated_at = NOW()`,
      [jobId, job.status || 'running', job.progress || 0, job.error || null, job.videoId || null, job.videoMediaId || null],
    );
  } catch (e) {
    console.error('video job persist failed:', e.message);
  }
}

async function loadJob(jobId) {
  const inMemory = jobs.get(jobId);
  if (inMemory) return inMemory;
  if (!pool || dbBroken) return null;
  try {
    const r = await pool.query('SELECT id, status, progress, error, video_id, video_media_id FROM video_jobs WHERE id = $1', [jobId]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    const job = {
      status: row.status, progress: row.progress || 0, error: row.error || null,
      videoId: row.video_id || null, videoMediaId: row.video_media_id || null, restored: true,
    };
    jobs.set(jobId, job);
    return job;
  } catch (e) {
    return null;
  }
}

/** Copies a finished render into the media store, so the link outlives the container. */
async function persistVideo(jobId) {
  try {
    const file = path.join(VIDEOS_DIR, jobId, 'output.mp4');
    if (!fs.existsSync(file)) return null;
    const size = fs.statSync(file).size;
    if (!size) return null;
    if (size > 45 * 1024 * 1024) {
      console.error('render too large to keep in the database:', size);
      return null;
    }
    const mime = 'video/mp4';
    const id = await mediaSave(fs.readFileSync(file), mime, 'render ' + jobId);
    return id;
  } catch (e) {
    console.error('video persist failed:', e.message);
    return null;
  }
}

async function downloadImage(url, dest) {
  // The image provider occasionally 500s under load; retry with backoff.
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 StudioAPI/1.0' } });
      if (!resp.ok) throw new Error('image download failed: ' + resp.status);
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(dest, buf);
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise(r => setTimeout(r, (attempt + 1) * 4000));
    }
  }
  throw lastErr;
}

const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf';

function escDrawtext(text) {
  // escape for ffmpeg drawtext
  return String(text).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\u2019").replace(/%/g, '\\%').replace(/(\r?\n)/g, ' ');
}

function buildSceneFilter(scene, W, H, FPS) {
  // base: image file or color background
  const dur = Math.max(1, Math.min(parseFloat(scene.duration) || 4, 30));
  const parts = [];
  if (scene.text && scene.text.trim()) {
    const size = Math.max(28, Math.round(W / 18));
    parts.push(`drawtext=fontfile=${FONT}:text='${escDrawtext(scene.text)}':fontcolor=#F3ECDA:fontsize=${size}:line_spacing=${Math.round(size * 0.5)}:x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=#0E2A2B@0.65:boxborderw=24`);
  }
  return { dur, parts };
}

app.post('/v1/video/render', async (req, res) => {
  const { title, width, height, fps } = req.body || {};
  const scenes = Array.isArray(req.body && req.body.scenes) ? req.body.scenes : null;
  if (!scenes || scenes.length === 0) return res.status(400).json({ error: 'scenes array with at least one scene is required' });
  if (scenes.length > 60) return res.status(400).json({ error: 'too many scenes (max 60)' });

  // Shape comes from `aspect` (square, 4:5, 16:9, 9:16 …), width+height for an exact
  // frame, and vertical otherwise.
  let size;
  try {
    size = resolveRenderSize(req.body || {});
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  const { W, H } = size;
  const FPS = Math.min(Math.max(parseInt(fps) || 30, 12), 30);
  const jobId = crypto.randomUUID();
  const hook = (req.body && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(req.body.webhook || ''))) ? String(req.body.webhook) : null;
  jobs.set(jobId, { status: 'queued', progress: 0, error: null, videoId: null, createdAt: Date.now(), webhook: hook, baseUrl: 'https://' + req.get('host') });

  const hasNarration = scenes.some(sc => sc.narration && String(sc.narration).trim());
  const reqSubtitles = !!(req.body && req.body.subtitles);

  // async render
  (async () => {
    const jobDir = path.join(VIDEOS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    try {
      // ---- narrated build: one audio-muxed segment per scene, then concat ----
      if (hasNarration) {
        const segFiles = [];
        const CAP_FONT = fs.existsSync('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf') ? '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' : FONT;
        const captionFilters = (narrText) => {
          const size = Math.max(30, Math.round(W / 22));
          const maxChars = Math.floor((W - 140) / (size * 0.55));
          const words = String(narrText).trim().split(/\s+/);
          const lines = [];
          let cur = '';
          for (const w of words) {
            const t = cur ? cur + ' ' + w : w;
            if (t.length > maxChars && cur) { lines.push(cur); cur = w; } else cur = t;
          }
          if (cur) lines.push(cur);
          const shown = lines.slice(0, 3).map(l => escDrawtext(l));
          const out = [];
          shown.forEach((ln, idx) => {
            const y = 'h*0.88-' + Math.round((shown.length - 1 - idx) * size * 1.4);
            out.push('drawtext=fontfile=' + CAP_FONT + ':text=\'' + ln + '\':fontcolor=white:fontsize=' + size + ':x=(w-text_w)/2:y=' + y + ':box=1:boxcolor=black@0.55:boxborderw=14');
          });
          return out;
        };
        for (let i = 0; i < scenes.length; i++) {
          const sc = scenes[i];
          if (!sc.image && !sc.text) throw new Error('scene ' + (i + 1) + ': needs image or text');
          let dur = Math.max(1, Math.min(parseFloat(sc.duration) || 4, 30));
          let narrPath = null;
          if (sc.narration && String(sc.narration).trim()) {
            narrPath = path.join(jobDir, 'narr' + i + '.mp3');
            await speakText(sc.narration, sc.voice, sc.rate, narrPath);
            const ad = await mediaDuration(narrPath);
            dur = Math.max(dur, Math.min(ad + 0.8, 60));
          }
          const parts = [];
          const vf = ['scale=' + W * 1.5 + ':' + H * 1.5 + ':force_original_aspect_ratio=increase', 'crop=' + W * 1.5 + ':' + H * 1.5];
          let baseInput;
          if (sc.image) {
            const imgPath = path.join(jobDir, 'scene' + i + '.img');
            await downloadImage(sc.image, imgPath);
            baseInput = ['-loop', '1', '-framerate', String(FPS), '-t', String(dur), '-i', imgPath];
          } else {
            baseInput = ['-f', 'lavfi', '-t', String(dur), '-i', 'color=c=0x0E2A2B:s=' + W + 'x' + H + ':r=' + FPS];
          }
          if (sc.text && String(sc.text).trim()) {
            const size = Math.max(28, Math.round(W / 18));
            parts.push('drawtext=fontfile=' + FONT + ":text='" + escDrawtext(sc.text) + "':fontcolor=#F3ECDA:fontsize=" + size + ':line_spacing=' + Math.round(size * 0.5) + ':x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=#0E2A2B@0.65:boxborderw=24');
          }
          if (narrPath && (sc.subtitles !== undefined ? !!sc.subtitles : reqSubtitles)) {
            parts.push(...captionFilters(sc.narration));
          }
          parts.push("zoompan=z='min(1+0.0006*in,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=" + W + 'x' + H + ':fps=' + FPS, 'format=yuv420p');
          const seg = path.join(jobDir, 'seg' + i + '.mp4');
          const args = ['-y', ...baseInput];
          const vfFull = (sc.image ? vf.join(',') + ',' : '') + parts.join(',');
          if (narrPath) {
            args.push('-i', narrPath, '-vf', vfFull, '-t', String(dur), '-af', 'apad', '-threads', '1', '-filter_threads', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.0', '-c:a', 'aac', '-b:a', '128k', '-shortest', seg);
          } else {
            args.push('-vf', vfFull, '-t', String(dur), '-threads', '1', '-filter_threads', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.0', seg);
          }
          await execFileAsync('ffmpeg', args, { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
          segFiles.push(seg);
          jobs.get(jobId).progress = Math.round(((i + 1) / scenes.length) * 85);
        }
        const listPath = path.join(jobDir, 'list.txt');
        fs.writeFileSync(listPath, segFiles.map(f => "file '" + f.replace(/'/g, "'\''") + "'").join('\n'));
        const outPath = path.join(jobDir, 'output.mp4');
        const hasAudio = segFiles.length > 0 && scenes.some(sc => sc.narration && String(sc.narration).trim());
        await execFileAsync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', outPath], { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
        jobs.get(jobId).status = 'done';
        jobs.get(jobId).progress = 100;
        jobs.get(jobId).videoId = jobId;
        jobs.get(jobId).videoMediaId = await persistVideo(jobId);
        await saveJob(jobId);
        fireWebhook(jobs.get(jobId));
        return;
      }
      const inputs = [];
      const filters = [];
      const concatLabels = [];
      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        if (!sc.image && !sc.text) throw new Error(`scene ${i + 1}: needs image or text`);
        const { dur, parts } = buildSceneFilter(sc, W, H, FPS);
        const ext = [];
        if (sc.image) {
          const imgPath = path.join(jobDir, `scene${i}.img`);
          await downloadImage(sc.image, imgPath);
          inputs.push('-loop', '1', '-t', String(dur), '-i', imgPath);
          ext.push('scale=' + W * 1.1 + ':' + H * 1.1 + ':force_original_aspect_ratio=increase', 'crop=' + W + ':' + H);
        } else {
          inputs.push('-f', 'lavfi', '-t', String(dur), '-i', `color=c=0x0E2A2B:s=${W}x${H}:r=${FPS}`);
        }
        ext.push(...parts);
        ext.push(`zoompan=z='1+0.0005*in':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${FPS}`, 'format=yuv420p', `trim=duration=${dur}`, 'setpts=PTS-STARTPTS');
        filters.push(`[${i}:v]${ext.join(',')}[v${i}]`);
        concatLabels.push(`[v${i}]`);
        jobs.get(jobId).progress = Math.round(((i + 1) / scenes.length) * 80);
      }
      const fc = filters.join(';') + ';' + concatLabels.join('') + `concat=n=${scenes.length}:v=1:a=0[outv]`;
      const outPath = path.join(jobDir, 'output.mp4');
      const inputArgs = [];
      for (let i = 0; i < inputs.length; i += 2) inputArgs.push(inputs[i], inputs[i + 1]);
      const args = ['-y'];
      args.push(...inputArgs, '-filter_complex', fc, '-map', '[outv]', '-threads', '1', '-filter_threads', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p', '-r', String(FPS), outPath);
      await execFileAsync('ffmpeg', args, { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
      const videoId = jobId;
      jobs.get(jobId).status = 'done';
      jobs.get(jobId).progress = 100;
      jobs.get(jobId).videoId = videoId;
      jobs.get(jobId).videoMediaId = await persistVideo(jobId);
      await saveJob(jobId);
      fireWebhook(jobs.get(jobId));
    } catch (e) {
      jobs.get(jobId).status = 'failed';
      jobs.get(jobId).error = e.message;
      await saveJob(jobId);
      fireWebhook(jobs.get(jobId));
    }
  })();

  res.status(202).json({ job_id: jobId, status_url: `/v1/video/status/${jobId}`, video_url: `/v1/video/file/${jobId}` });
});

// ---------- image -> video (Ken Burns) ----------
const KB_EFFECTS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'static'];
app.post('/v1/video/from-image', async (req, res) => {
  const b = req.body || {};
  const imageUrl = b.image_url || b.image;
  if (!imageUrl || !/^https:\/\//.test(String(imageUrl))) return res.status(400).json({ error: 'https image_url is required' });
  const duration = Math.min(Math.max(parseFloat(b.duration) || 8, 2), 30);
  const effect = KB_EFFECTS.includes(b.effect) ? b.effect : 'zoom_in';
  const isWide = b.aspect === 'wide' || b.aspect === 'landscape';
  const W = isWide ? 1280 : 1080, H = isWide ? 720 : 1920;
  const FPS = 30;
  const caption = (b.text && String(b.text).trim()) ? String(b.text).trim() : null;
  const jobId = crypto.randomUUID();
  const hook = (req.body && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(req.body.webhook || ''))) ? String(req.body.webhook) : null;
  jobs.set(jobId, { status: 'queued', progress: 10, error: null, videoId: null, createdAt: Date.now(), webhook: hook, baseUrl: 'https://' + req.get('host') });
  (async () => {
    const jobDir = path.join(VIDEOS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    try {
      const imgPath = path.join(jobDir, 'source.img');
      await downloadImage(imageUrl, imgPath);
      jobs.get(jobId).progress = 40;
      const N = Math.round(duration * FPS);
      let z, x, y;
      switch (effect) {
        case 'zoom_out': z = 'max(1.25-' + (0.25 / N).toFixed(6) + '*in,1.0)'; x = 'iw/2-(iw/zoom/2)'; y = 'ih/2-(ih/zoom/2)'; break;
        case 'pan_left': z = '1.25'; x = '(iw-iw/zoom)*max(1-in/' + N + ',0)'; y = 'ih/2-(ih/zoom/2)'; break;
        case 'pan_right': z = '1.25'; x = '(iw-iw/zoom)*min(in/' + N + ',1)'; y = 'ih/2-(ih/zoom/2)'; break;
        case 'static': z = '1'; x = '0'; y = '0'; break;
        default: z = 'min(1+' + (0.25 / N).toFixed(6) + '*in,1.25)'; x = 'iw/2-(iw/zoom/2)'; y = 'ih/2-(ih/zoom/2)';
      }
      const parts = [
        'scale=' + Math.round(W * 1.5) + ':' + Math.round(H * 1.5) + ':force_original_aspect_ratio=increase',
        'crop=' + Math.round(W * 1.5) + ':' + Math.round(H * 1.5)
      ];
      if (effect === 'static') {
        parts.push('scale=' + W + ':' + H);
      } else {
        parts.push("zoompan=z='" + z + "':x='" + x + "':y='" + y + "':d=1:s=" + W + 'x' + H + ':fps=' + FPS);
      }
      if (caption) {
        const size = Math.max(28, Math.round(W / 18));
        parts.push('drawtext=fontfile=' + FONT + ":text='" + escDrawtext(caption) + "':fontcolor=#F3ECDA:fontsize=" + size + ':line_spacing=' + Math.round(size * 0.5) + ':x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=#0E2A2B@0.65:boxborderw=24');
      }
      parts.push('format=yuv420p');
      const args = ['-y', '-threads', '1', '-filter_threads', '1', '-loop', '1', '-framerate', String(FPS), '-t', String(duration), '-i', imgPath,
        '-vf', parts.join(','), '-r', String(FPS), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p',
        path.join(jobDir, 'output.mp4')];
      await execFileAsync('ffmpeg', args, { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
      jobs.get(jobId).status = 'done';
      jobs.get(jobId).progress = 100;
      jobs.get(jobId).videoId = jobId;
    } catch (e) {
      jobs.get(jobId).status = 'failed';
      jobs.get(jobId).error = e.message;
      fireWebhook(jobs.get(jobId));
    }
  })();
  res.status(202).json({ job_id: jobId, effect, duration, status_url: '/v1/video/status/' + jobId, video_url: '/v1/video/file/' + jobId });
});

function fireWebhook(job) {
  if (!job || !job.webhook) return;
  const payload = { event: job.status === 'done' ? 'render.completed' : 'render.failed', job_id: job.videoId || job.jobId, status: job.status, error: job.error || null, video_url: job.status === 'done' ? job.baseUrl + '/v1/video/file/' + job.videoId : null };
  fetch(job.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    .catch(e => console.error('webhook delivery failed:', e.message));
}

// ---------- Phase E: real image-to-video (true motion footage) ----------
// Unlike /v1/video/from-image (Ken Burns pans over stills), these models
// generate REAL motion: characters walk, cloth moves, smoke drifts.
// Requires REPLICATE_API_TOKEN or FAL_KEY (set in Render dashboard env).
// Premium provider costs are paid on YOUR provider account, not metered here
// beyond the normal 1-op free-tier metering.

const I2V_STYLES = {
  dark_fantasy_african: { label: 'African dark fantasy epic (Maker-of-Zulu style)', suffix: 'epic African dark fantasy movie scene, godly scale, dramatic moody lighting, drifting smoke and embers, deep shadows, ultra detailed, cinematic', negative: 'cartoon, anime, flat lighting, text, watermark' },
  cinematic_epic: { label: 'Photoreal cinematic epic', suffix: 'photorealistic cinematic film shot, shot on 70mm, shallow depth of field, dramatic lighting, subtle camera drift, film grain', negative: 'cartoon, anime, illustration, text, watermark' },
  anime: { label: 'Anime', suffix: 'anime film scene, hand-drawn cinematic animation, expressive motion, vivid colors, studio quality', negative: 'photorealistic, live action, text, watermark' },
  ghanaian_folktale: { label: 'Ghanaian folktale', suffix: 'West African village folktale scene, warm firelight, kente patterns, dust motes, gentle mystical atmosphere, cinematic', negative: 'text, watermark, modern city' },
  documentary: { label: 'Documentary realism', suffix: 'observational documentary footage, handheld camera, natural light, realistic everyday motion', negative: 'fantasy, stylized, text, watermark' },
  cartoon_3d: { label: '3D cartoon (Pixar-like)', suffix: 'polished 3D animated movie still brought to life, soft rim lighting, squash-and-stretch motion, vibrant', negative: 'photorealistic, horror, text, watermark' },
  horror: { label: 'Horror', suffix: 'dark horror movie scene, dread atmosphere, flickering light, slow creeping motion, fog', negative: 'cute, bright, cheerful, text, watermark' },
  action: { label: 'Action blockbuster', suffix: 'high-energy action movie shot, dynamic camera move, motion blur, explosive atmosphere', negative: 'static, slow, dull, text, watermark' },
  nature: { label: 'Nature / wildlife', suffix: 'breathtaking wildlife documentary shot, golden hour, animals moving naturally, 4K nature film', negative: 'text, watermark, cartoon' },
  dreamlike: { label: 'Dreamlike / spiritual', suffix: 'ethereal dreamlike scene, floating particles, soft glow, slow graceful motion, otherworldly', negative: 'harsh, gritty, text, watermark' }
};

// Model registry: tried in order until one accepts the job (some model ids
// change over time; 404/410/422 on one falls through to the next).
// Slugs and input shapes are checked against each model's published Replicate
// schema. Three things break a model silently, so get them right:
//   1. the slug must exist (a stale slug answers 404, not 400)
//   2. duration is an INTEGER enum, not a string
//   3. the first frame field is named differently by every model
const I2V_MODELS = [
  { key: 'kling', provider: 'replicate', model: 'kwaivgi/kling-v2.5-turbo-pro', build: (image, prompt, dur) => ({ prompt, start_image: image, duration: dur >= 10 ? 10 : 5 }) },
  { key: 'hailuo', provider: 'replicate', model: 'minimax/hailuo-02', build: (image, prompt, dur) => ({ prompt, first_frame_image: image, duration: dur >= 10 ? 10 : 6, resolution: dur >= 10 ? '768p' : '1080p' }) },
  // wan has no duration input: it renders num_frames at frames_per_second (16 by default), max 121 frames
  { key: 'wan', provider: 'replicate', model: 'wan-video/wan-2.2-i2v-fast', build: (image, prompt, dur) => ({ prompt, image, resolution: '720p', num_frames: dur >= 10 ? 121 : 81 }) },
  { key: 'kling', provider: 'fal', model: 'fal-ai/kling-video/v2.5-master/image-to-video', build: (image, prompt, dur) => ({ image_url: image, prompt, duration: dur >= 10 ? '10' : '5' }) },
  { key: 'hailuo', provider: 'fal', model: 'fal-ai/minimax/hailuo-02/standard/image-to-video', build: (image, prompt, dur) => ({ image_url: image, prompt }) },
  { key: 'wan', provider: 'fal', model: 'fal-ai/wan-i2i', build: (image, prompt, dur) => ({ image_url: image, prompt }) }
];
const I2V_DEFAULT_ORDER = process.env.I2V_MODEL ? [process.env.I2V_MODEL] : ['kling', 'hailuo', 'wan'];

function i2vProviderKey(provider) {
  return provider === 'fal' ? process.env.FAL_KEY : process.env.REPLICATE_API_TOKEN;
}

// An account holding less than $5 of Replicate credit is throttled to 6
// prediction creates per minute with a burst of 1, so the second model in a
// fallback chain is answered with a 429 that says nothing about the model
// itself. Back off and retry the same model instead of blaming it.
async function replicateStart(entry, input, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const resp = await fetch('https://api.replicate.com/v1/models/' + entry.model + '/predictions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.REPLICATE_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input })
    });
    const body = await resp.json().catch(() => ({}));
    if (resp.ok) return body;
    const e = new Error('replicate start failed ' + resp.status + ': ' + (body.detail || body.error || ''));
    e.status = resp.status;
    lastErr = e;
    if (resp.status !== 429 || i === attempts - 1) throw e;
    const detail = String(body.detail || '');
    const reset = detail.match(/resets? in ~?(\d+)s/i);
    const waitMs = Math.min(((reset ? parseInt(reset[1], 10) : 10) + 2) * 1000, 65000);
    console.log('replicate throttled creating a prediction, retry ' + (i + 1) + '/' + (attempts - 1) + ' in ' + Math.round(waitMs / 1000) + 's');
    await new Promise(r => setTimeout(r, waitMs));
  }
  throw lastErr;
}

async function replicatePoll(pred) {
  const r = await fetch(pred.urls.get, { headers: { Authorization: 'Bearer ' + process.env.REPLICATE_API_TOKEN } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('replicate poll failed ' + r.status); e.status = r.status; throw e; }
  return body;
}

async function falStart(entry, input) {
  const resp = await fetch('https://queue.fal.run/' + entry.model, {
    method: 'POST',
    headers: { Authorization: 'Key ' + process.env.FAL_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) { const e = new Error('fal start failed ' + resp.status + ': ' + (body.detail || body.error || '')); e.status = resp.status; throw e; }
  return body;
}

async function falResult(q) {
  // poll queue status then fetch response
  for (let i = 0; i < 140; i++) {
    const r = await fetch(q.status_url, { headers: { Authorization: 'Key ' + process.env.FAL_KEY } });
    const st = await r.json().catch(() => ({}));
    if (st.status === 'COMPLETED') break;
    if (st.status === 'FAILED') throw new Error('fal job failed');
    await new Promise(rs => setTimeout(rs, 5000));
  }
  const r2 = await fetch(q.response_url, { headers: { Authorization: 'Key ' + process.env.FAL_KEY } });
  return r2.json();
}

function extractVideoUrl(output) {
  if (!output) return null;
  if (typeof output === 'string' && /^https?:\/\//.test(output)) return output;
  if (Array.isArray(output)) { for (const o of output) { const u = extractVideoUrl(o); if (u) return u; } return null; }
  if (typeof output === 'object') return extractVideoUrl(output.url || output.video || (output.output && output.output.url));
  return null;
}

async function downloadVideoToDisk(url, dest) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('video download failed: ' + resp.status);
  const ws = fs.createWriteStream(dest);
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      ws.write(Buffer.from(value));
    }
  } finally { ws.end(); }
  await new Promise((res, rej) => { ws.on('finish', res); ws.on('error', rej); });
}

app.get('/v1/video/styles', (req, res) => {
  const styles = {};
  for (const [k, v] of Object.entries(I2V_STYLES)) styles[k] = v.label;
  res.json({ styles, models: I2V_DEFAULT_ORDER, custom_prompt: 'pass any style as free text in `prompt`', providers: { replicate: !!process.env.REPLICATE_API_TOKEN, fal: !!process.env.FAL_KEY } });
});

app.post('/v1/video/image-to-video', async (req, res) => {
  const b = req.body || {};
  const imageUrl = b.image_url || b.image;
  if (!imageUrl || !/^https:\/\//.test(String(imageUrl))) return res.status(400).json({ error: 'https image_url is required' });
  const duration = Math.min(Math.max(parseFloat(b.duration) || 5, 2), 10);
  const styleKey = b.style ? String(b.style) : (b.preset ? String(b.preset) : null);
  let style = null;
  if (styleKey) {
    if (!I2V_STYLES[styleKey]) return res.status(400).json({ error: 'unknown style: ' + styleKey, available: Object.keys(I2V_STYLES) });
    style = I2V_STYLES[styleKey];
  }
  const userPrompt = (typeof b.prompt === 'string') ? b.prompt.trim() : '';
  if (!styleKey && !userPrompt) return res.status(400).json({ error: 'style or prompt is required', available_styles: Object.keys(I2V_STYLES) });
  let motion = (typeof b.motion === 'string') ? b.motion.trim() : ''; // optional camera/subject direction
  let prompt = userPrompt;
  if (style) prompt = prompt ? prompt + ', ' + style.suffix : style.suffix;
  if (motion) prompt += '. ' + motion;

  const providers = [];
  if (process.env.REPLICATE_API_TOKEN) providers.push('replicate');
  if (process.env.FAL_KEY) providers.push('fal');
  if (!providers.length) return res.status(503).json({
    error: 'Image-to-video is not configured yet. Add REPLICATE_API_TOKEN (replicate.com/account/api-tokens) or FAL_KEY (fal.ai) as an environment variable in your Render dashboard, then redeploy.',
    how_to: ['Render Dashboard -> studio-api -> Environment -> Add Environment Variable REPLICATE_API_TOKEN', 'Manual Deploy -> Deploy latest commit', 'Provider credit is pre-paid on your replicate/fal.ai account (roughly $0.03-0.30 per second of video)']
  });

  // model preference: b.model (key), b.provider, then default order filtered to configured providers
  let candidates = I2V_MODELS.filter(m => providers.includes(m.provider));
  if (b.model || b.provider) {
    const want = String(b.model || '').toLowerCase();
    const pref = String(b.provider || '').toLowerCase();
    candidates = I2V_MODELS.filter(m =>
      (!pref || m.provider === pref) && (!want || m.key === want) && providers.includes(m.provider));
    if (!candidates.length) return res.status(400).json({ error: 'no configured model matches model/provider', configured_providers: providers });
  }
  if (!candidates.length) return res.status(503).json({ error: 'no image-to-video model available for configured providers', configured_providers: providers });

  const jobId = crypto.randomUUID();
  const hook = (req.body && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(req.body.webhook || ''))) ? String(req.body.webhook) : null;
  jobs.set(jobId, { status: 'queued', progress: 10, error: null, videoId: null, createdAt: Date.now(), webhook: hook, baseUrl: 'https://' + req.get('host'), i2v: true });
  (async () => {
    const jobDir = path.join(VIDEOS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const job = jobs.get(jobId);
    try {
      let videoUrl = null, usedModel = null, lastErr = null;
      for (const entry of candidates) {
        try {
          job.progress = 30; job.status = 'processing';
          if (entry.provider === 'replicate') {
            const pred = await replicateStart(entry, entry.build(imageUrl, prompt, duration));
            for (let i = 0; i < 150; i++) {
              const st = await replicatePoll(pred);
              if (st.status === 'succeeded') { videoUrl = extractVideoUrl(st.output); break; }
              if (st.status === 'failed' || st.status === 'canceled') throw new Error('prediction failed: ' + (st.error || 'unknown'));
              job.progress = Math.min(90, 30 + Math.round(60 * (i / 100)));
              await new Promise(rs => setTimeout(rs, 5000));
            }
          } else {
            const q = await falStart(entry, entry.build(imageUrl, prompt, duration));
            const result = await falResult(q);
            videoUrl = extractVideoUrl(result);
          }
          if (!videoUrl) throw new Error('provider returned no video URL');
          usedModel = entry.provider + ':' + entry.model;
          break;
        } catch (e) {
          lastErr = e;
          console.error('i2v attempt failed (' + entry.provider + '/' + entry.model + '):', e.message);
          const retryable = ![401, 402, 403].includes(e.status); // auth/billing errors won't fix by switching model
          if (!retryable) break;
        }
      }
      if (!videoUrl) throw new Error(lastErr ? lastErr.message : 'all models failed');
      job.progress = 95;
      await downloadVideoToDisk(videoUrl, path.join(jobDir, 'output.mp4'));
      job.status = 'done'; job.progress = 100; job.videoId = jobId; job.model = usedModel;
    } catch (e) {
      job.status = 'failed'; job.error = e.message;
    }
    fireWebhook(jobs.get(jobId));
  })();
  res.status(202).json({ job_id: jobId, style: styleKey, prompt, duration, models_tried: candidates.map(c => c.provider + ':' + c.model), status_url: '/v1/video/status/' + jobId, video_url: '/v1/video/file/' + jobId });
});

// ---------- text -> pdf (lesson sheets with Arabic + grammar) ----------
app.post('/v1/pdf/generate', async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim();
  const sections = Array.isArray(b.sections) ? b.sections : [];
  if (!title) return res.status(400).json({ error: 'title is required' });
  if (!sections.length) return res.status(400).json({ error: 'sections array with at least one section is required' });
  if (sections.length > 40) return res.status(400).json({ error: 'too many sections (max 40)' });
  const clean = sections.map(s => ({ heading: String((s && s.heading) || '').slice(0, 200), body: String((s && s.body) || '').slice(0, 8000) }));
  const spec = { title: title.slice(0, 200), subtitle: String(b.subtitle || '').slice(0, 200), footer: String(b.footer || '').slice(0, 200), sections: clean };
  const specPath = path.join(os.tmpdir(), 'pdf-' + crypto.randomUUID() + '.json');
  const outPath = path.join(os.tmpdir(), 'pdf-' + crypto.randomUUID() + '.pdf');
  try {
    fs.writeFileSync(specPath, JSON.stringify(spec));
    await execFileAsync('python3', [path.join(__dirname, 'scripts', 'make_pdf.py'), specPath, outPath], { timeout: 120000, maxBuffer: 1024 * 1024 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="lesson.pdf"');
    const stream = fs.createReadStream(outPath);
    stream.on('close', () => { try { fs.unlinkSync(specPath); fs.unlinkSync(outPath); } catch (e) {} });
    stream.pipe(res);
  } catch (e) {
    try { fs.unlinkSync(specPath); fs.unlinkSync(outPath); } catch (e2) {}
    res.status(500).json({ error: 'PDF generation failed: ' + e.message });
  }
});

// ---------- text -> speech ----------
const VOICE_RE = /^[a-z]{2,4}-[A-Z]{2}-[A-Za-z]+$/;
const DEFAULT_VOICE = 'en-US-GuyNeural';

async function speakText(text, voice, rate, outPath) {
  const v = VOICE_RE.test(String(voice || '')) ? String(voice) : DEFAULT_VOICE;
  const r = /^-?\d+%$/.test(String(rate || '')) ? String(rate) : '+0%';
  // edge-tts streams the audio, so a dropped connection leaves a truncated MP3 that
  // ffprobe cannot read and the whole film then fails at assembly. Check the bytes
  // and re-speak instead of handing a broken track to ffmpeg.
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      try { fs.unlinkSync(outPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      await execFileAsync('edge-tts', ['--voice', v, '--rate=' + r, '--text', String(text).slice(0, 2000), '--write-media', outPath], { timeout: 120000, maxBuffer: 1024 * 1024 });
      const size = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      if (size < 2048) {
        lastError = new Error('narration audio came back empty (' + size + ' bytes)');
      } else {
        const seconds = await mediaDuration(outPath).catch(() => 0);
        if (seconds > 0.2) return;
        lastError = new Error('narration audio was unreadable (' + size + ' bytes)');
      }
    } catch (e) {
      lastError = e;
    }
    await new Promise((done) => setTimeout(done, 800 * (attempt + 1)));
  }
  throw lastError || new Error('narration failed');
}

async function mediaDuration(p) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p], { timeout: 60000 });
  return parseFloat(stdout.trim()) || 0;
}

app.post('/v1/audio/speak', async (req, res) => {
  const b = req.body || {};
  const text = String(b.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  if (text.length > 2000) return res.status(400).json({ error: 'text too long (max 2000 chars)' });
  const voice = VOICE_RE.test(String(b.voice || '')) ? String(b.voice) : DEFAULT_VOICE;
  const tmp = path.join(os.tmpdir(), 'speak-' + crypto.randomUUID() + '.mp3');
  try {
    await speakText(text, b.voice, b.rate, tmp);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', 'attachment; filename="speech.mp3"');
    const stream = fs.createReadStream(tmp);
    stream.on('close', () => { try { fs.unlinkSync(tmp); } catch (e) {} });
    stream.pipe(res);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    res.status(500).json({ error: 'speech generation failed: ' + e.message });
  }
});

app.get('/v1/video/status/:id', async (req, res) => {
  const job = await loadJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found on this instance and not in the database' });
  res.json({
    status: job.status,
    progress: job.progress,
    error: job.error,
    model: job.model || null,
    video_url: job.status === 'done' ? (job.videoMediaId ? '/media/' + job.videoMediaId : `/v1/video/file/${job.videoId || req.params.id}`) : null,
    restored: !!job.restored,
  });
});

app.get('/v1/video/file/:id', async (req, res) => {
  const job = await loadJob(req.params.id);
  const p = path.join(VIDEOS_DIR, req.params.id, 'output.mp4');
  if (!fs.existsSync(p)) {
    // The container's disk is ephemeral; the stored copy is what survives a restart.
    if (job && job.videoMediaId) return res.redirect(302, '/media/' + job.videoMediaId);
    if (!job) return res.status(404).json({ error: 'job not found — no record of it here or in the database' });
    if (job.status === 'done') return res.status(410).json({ error: 'the render finished but its file was not kept (too large for the store) — render again' });
    if (job.status === 'failed') return res.status(409).json({ error: 'the render failed: ' + (job.error || 'unknown reason') });
    return res.status(409).json({ error: 'still rendering', progress: job.progress });
  }
  if (!job || job.status !== 'done') return res.status(409).json({ error: 'still rendering', progress: job && job.progress });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="studio-${req.params.id.slice(0, 8)}.mp4"`);
  fs.createReadStream(p).pipe(res);
});
app.get('/v1/video/thumbnail/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done') return res.status(404).json({ error: 'video not ready or not found' });
  const p = path.join(VIDEOS_DIR, req.params.id, 'output.mp4');
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'video file missing' });
  const at = Math.min(Math.max(parseFloat(req.query.at) || 1, 0), 600);
  const title = String(req.query.text || '').slice(0, 80);
  const outPath = path.join(VIDEOS_DIR, req.params.id, 'thumb.jpg');
  try {
    const vf = title ? ["drawtext=fontfile=" + FONT + ":text='" + escDrawtext(title) + "':fontcolor=#F3ECDA:fontsize=72:x=(w-text_w)/2:y=h*0.3:box=1:boxcolor=#0E2A2B@0.7:boxborderw=28"] : [];
    await execFileAsync('ffmpeg', ['-y', '-ss', String(at), '-i', p, '-frames:v', '1', '-vf', (vf.length ? vf.join(',') + ',' : '') + 'scale=1080:-2', '-q:v', '3', outPath], { timeout: 60000 });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', 'attachment; filename="thumbnail.jpg"');
    fs.createReadStream(outPath).pipe(res);
  } catch (e) {
    res.status(500).json({ error: 'thumbnail failed: ' + e.message });
  }
});

// ---------- content creation ----------
// POST /v1/content/generate { type: 'shorts_script'|'lesson'|'social_post', topic, tone? }
function buildContent(t, topic, a) {
  if (!topic) return null;
  const title = topic.replace(/\b\w/g, (c) => c.toUpperCase());

  if (t === 'shorts_script') {
    return {
      type: 'shorts_script', topic,
      hook: `Stop scrolling. ${title} — explained in 60 seconds.`,
      scenes: [
        { text: `Assalamu alaikum. Today: ${topic}`, duration: 4 },
        { text: 'Point 1 — the core idea, simply stated', duration: 6 },
        { text: 'Point 2 — the evidence (Quran / authentic hadith)', duration: 6 },
        { text: 'Point 3 — what it means for your daily life', duration: 6 },
        { text: 'Follow for daily Islamic knowledge.', duration: 4 },
      ],
      caption: `${title} explained. #islam #islamic #muslim #quran #shorts`,
      note: 'Pair with GET /v1/quran/* and /v1/hadith/* on the Ilm API to fill in authentic evidence.',
    };
  }
  if (t === 'lesson') {
    return {
      type: 'lesson', topic,
      outline: {
        objectives: [`Understand the meaning of ${topic}`, 'Memorize key Arabic terms with harakaat', 'Apply the lesson practically'],
        sections: ['Introduction and relevance', 'Arabic text with full vocalization', 'Translation and explanation', 'Grammar rules (Qawaa\'id Nahwiyyah)', 'Review questions'],
        homework: [`Write the Arabic text of ${topic} from memory`, 'Prepare 3 questions for the next class'],
      },
      note: 'Enrich with Ilm API: /v1/quran, /v1/tafsir, /v1/hadith, /v1/duas.',
    };
  }
  if (t === 'social_post') {
    return {
      type: 'social_post', topic,
      posts: {
        whatsapp: `${title}\n\nA short, beneficial reminder about ${topic} for ${a}. Keep it sincere and sourced.`,
        x_twitter: `${title} — a thread. 1/`,
        instagram_caption: `${title} ✨ Swipe for the full reminder. #islamicreminder #deen`,
      },
    };
  }
  return null;
}

// ---------- content creation ----------
app.post('/v1/content/generate', (req, res) => {
  const { type, topic, audience } = req.body || {};
  if (!topic) return res.status(400).json({ error: 'topic is required' });
  const result = buildContent(String(type || 'shorts_script').toLowerCase(), String(topic).trim(), audience || 'general Muslim audience');
  if (!result) return res.status(400).json({ error: 'type must be shorts_script, lesson, or social_post' });
  res.json(result);
});

// ---------- workflow engine (chained multi-step generation) ----------
// POST /v1/workflows { name?, steps: [{ id?, action: 'image'|'speech'|'animate'|'content', params: {...} }], webhook? }
// Later steps reference earlier outputs with {{stepId.field}} template strings.
const WF_ACTIONS = ['image', 'speech', 'animate', 'content'];
const wfJobs = new Map(); // id -> job object

function resolveTemplates(value, results) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([A-Za-z][\w-]*(?:\.[\w-]+)*)\s*\}\}/g, (m, ref) => {
      const parts = ref.split('.');
      const out = results[parts.shift()];
      let v = out;
      for (const p of parts) v = (v && typeof v === 'object') ? v[p] : undefined;
      return (v === undefined || v === null) ? m : String(v);
    });
  }
  if (Array.isArray(value)) return value.map(v => resolveTemplates(v, results));
  if (value && typeof value === 'object') { const o = {}; for (const k of Object.keys(value)) o[k] = resolveTemplates(value[k], results); return o; }
  return value;
}

async function wfSaveDb(job) {
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO workflows (id, key, name, status, steps, error) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET status=$4, steps=$5, error=$6, updated_at=NOW()',
      [job.id, job.key, job.name || null, job.status, JSON.stringify(job.steps), job.error || null]
    );
  } catch (e) { console.error('workflow persist failed:', e.message); }
}

async function wfImage(p) {
  return generateImage({
    prompt: p.prompt, preset: p.preset, width: p.width, height: p.height,
    model: p.model, seed: p.seed, baseUrl: p.baseUrl || null
  });
}

async function wfSpeech(p, job, dir, idx) {
  const text = String(p.text || '').trim();
  if (!text) throw new Error('speech step needs text');
  const voice = VOICE_RE.test(String(p.voice || '')) ? p.voice : DEFAULT_VOICE;
  const fname = 's' + idx + '.mp3';
  await speakText(text, voice, p.rate, path.join(dir, fname));
  return { url: job.baseUrl + '/v1/workflows/' + job.id + '/files/' + fname, text, voice, file: fname };
}

async function wfAnimate(p, job, dir, idx) {
  const imageUrl = p.image_url || p.image;
  if (!imageUrl || !/^https:\/\//.test(String(imageUrl))) throw new Error('animate step needs an https image_url');
  const duration = Math.min(Math.max(parseFloat(p.duration) || 8, 2), 30);
  const effect = KB_EFFECTS.includes(p.effect) ? p.effect : 'zoom_in';
  const isWide = p.aspect === 'wide' || p.aspect === 'landscape';
  const W = isWide ? 1280 : 1080, H = isWide ? 720 : 1920, FPS = 30;
  const caption = (p.text && String(p.text).trim()) ? String(p.text).trim() : null;
  const imgPath = path.join(dir, 'anim' + idx + '.img');
  await downloadImage(String(imageUrl), imgPath);
  const fname = 's' + idx + '.mp4';
  const outPath = path.join(dir, fname);
  const N = Math.round(duration * FPS);
  let z, x, y;
  switch (effect) {
    case 'zoom_out': z = 'max(1.25-' + (0.25 / N).toFixed(6) + '*in,1.0)'; x = 'iw/2-(iw/zoom/2)'; y = 'ih/2-(ih/zoom/2)'; break;
    case 'pan_left': z = '1.25'; x = '(iw-iw/zoom)*max(1-in/' + N + ',0)'; y = 'ih/2-(ih/zoom/2)'; break;
    case 'pan_right': z = '1.25'; x = '(iw-iw/zoom)*min(in/' + N + ',1)'; y = 'ih/2-(ih/zoom/2)'; break;
    case 'static': z = '1'; x = '0'; y = '0'; break;
    default: z = 'min(1+' + (0.25 / N).toFixed(6) + '*in,1.25)'; x = 'iw/2-(iw/zoom/2)'; y = 'ih/2-(ih/zoom/2)';
  }
  const parts = ['scale=' + Math.round(W * 1.3) + ':' + Math.round(H * 1.3) + ':force_original_aspect_ratio=increase', 'crop=' + Math.round(W * 1.3) + ':' + Math.round(H * 1.3)];
  if (effect === 'static') parts.push('scale=' + W + ':' + H);
  else parts.push("zoompan=z='" + z + "':x='" + x + "':y='" + y + "':d=1:s=" + W + 'x' + H + ':fps=' + FPS);
  if (caption) {
    const size = Math.max(28, Math.round(W / 18));
    parts.push('drawtext=fontfile=' + FONT + ":text='" + escDrawtext(caption) + "':fontcolor=#F3ECDA:fontsize=" + size + ':line_spacing=' + Math.round(size * 0.5) + ':x=(w-text_w)/2:y=h*0.72:box=1:boxcolor=#0E2A2B@0.65:boxborderw=24');
  }
  parts.push('format=yuv420p');
  // memory-lean encode for small containers (Render free tier is 512MB)
  await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-filter_threads', '1', '-loop', '1', '-framerate', String(FPS), '-t', String(duration), '-i', imgPath, '-vf', parts.join(','), '-r', String(FPS), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p', outPath], { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
  return { url: job.baseUrl + '/v1/workflows/' + job.id + '/files/' + fname, duration, effect, image: String(imageUrl), file: fname };
}

function wfContent(p) {
  const r = buildContent(String(p.type || 'shorts_script').toLowerCase(), String(p.topic || '').trim(), String(p.audience || 'general Muslim audience'));
  if (!r) throw new Error('content step: type must be shorts_script, lesson, or social_post');
  if (!r.topic) throw new Error('content step needs a topic');
  return r;
}

const WF_RUNNERS = { image: wfImage, speech: wfSpeech, animate: wfAnimate, content: wfContent };

async function runWorkflow(job, rawSteps) {
  const results = {};
  const dir = path.join(WORK_DIR, 'workflows', job.id);
  fs.mkdirSync(dir, { recursive: true });
  job.status = 'running';
  try {
    for (let i = 0; i < rawSteps.length; i++) {
      const step = job.steps[i];
      const p = resolveTemplates(rawSteps[i].params || {}, results);
      const output = await WF_RUNNERS[step.action](p, job, dir, i);
      step.status = 'done';
      step.output = output;
      results[step.id] = output;
      job.progress = Math.round(((i + 1) / rawSteps.length) * 100);
      wfSaveDb(job);
    }
    job.status = 'done';
    job.progress = 100;
  } catch (e) {
    job.status = 'failed';
    job.error = e.message;
    const failed = job.steps.find(s => s.status === 'pending');
    if (failed) { failed.status = 'failed'; failed.error = e.message; }
  }
  wfSaveDb(job);
  if (job.webhook) {
    fetch(job.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: job.status === 'done' ? 'workflow.completed' : 'workflow.failed', workflow_id: job.id, status: job.status, error: job.error || null, steps: job.steps.map(s => ({ id: s.id, action: s.action, status: s.status, output: s.output || null })) }) })
      .catch(e => console.error('workflow webhook failed:', e.message));
  }
}

app.post('/v1/workflows', async (req, res) => {
  const b = req.body || {};
  const rawSteps = Array.isArray(b.steps) ? b.steps : null;
  if (!rawSteps || rawSteps.length === 0) return res.status(400).json({ error: 'steps array with at least one step is required' });
  if (rawSteps.length > 20) return res.status(400).json({ error: 'too many steps (max 20)' });
  const seen = new Set();
  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i] || {};
    if (!WF_ACTIONS.includes(st.action)) return res.status(400).json({ error: 'step ' + (i + 1) + ': action must be one of ' + WF_ACTIONS.join(', ') });
    let id = st.id ? String(st.id) : 's' + (i + 1);
    if (!/^[a-zA-Z][\w-]{0,39}$/.test(id)) return res.status(400).json({ error: 'step ' + (i + 1) + ': invalid id (letters, digits, - _)' });
    if (seen.has(id)) return res.status(400).json({ error: 'step ' + (i + 1) + ': duplicate id ' + id });
    seen.add(id);
    rawSteps[i].id = id;
  }
  const hook = /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(b.webhook || '')) ? String(b.webhook) : null;
  const id = crypto.randomUUID();
  const job = {
    id, key: req.apiKey, name: b.name ? String(b.name).slice(0, 120) : null,
    status: 'queued', progress: 0, error: null, webhook: hook,
    baseUrl: 'https://' + req.get('host'),
    createdAt: Date.now(),
    steps: rawSteps.map(st => ({ id: st.id, action: st.action, status: 'pending', output: null, error: null })),
  };
  wfJobs.set(id, job);
  wfSaveDb(job);
  runWorkflow(job, rawSteps).catch(e => console.error('workflow crashed:', e.message));
  res.status(202).json({ id, name: job.name, status: 'queued', steps: job.steps.length, poll: '/v1/workflows/' + id, docs: 'later steps can use earlier outputs via {{stepId.field}}' });
});

app.get('/v1/workflows/list', (req, res) => {
  const mine = [...wfJobs.values()].filter(j => j.key === req.apiKey).sort((a, b2) => b2.createdAt - a.createdAt).slice(0, 50);
  res.json({ workflows: mine.map(j => ({ id: j.id, name: j.name, status: j.status, steps: j.steps.length, created_at: new Date(j.createdAt).toISOString() })) });
});

app.get('/v1/workflows/:id', async (req, res) => {
  const job = wfJobs.get(req.params.id);
  if (job) {
    if (job.key !== req.apiKey) return res.status(404).json({ error: 'workflow not found' });
    return res.json({ id: job.id, name: job.name, status: job.status, progress: job.progress, error: job.error, steps: job.steps, created_at: new Date(job.createdAt).toISOString() });
  }
  // server may have restarted; the database keeps the last persisted state
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM workflows WHERE id = $1', [req.params.id]);
      if (r.rowCount) {
        const row = r.rows[0];
        if (row.key !== req.apiKey) return res.status(404).json({ error: 'workflow not found' });
        return res.json({ id: row.id, name: row.name, status: row.status, progress: row.status === 'done' ? 100 : null, error: row.error, steps: row.steps || [], created_at: row.created_at, note: 'state restored from database (service restarted)' });
      }
    } catch (e) { console.error('workflow restore failed:', e.message); }
  }
  res.status(404).json({ error: 'workflow not found' });
});

app.get('/v1/workflows/:id/files/:name', (req, res) => {
  const job = wfJobs.get(req.params.id);
  if (!job || job.key !== req.apiKey) return res.status(404).json({ error: 'workflow not found' });
  const name = String(req.params.name);
  if (!/^[\w.-]+$/.test(name)) return res.status(400).json({ error: 'invalid file name' });
  const p = path.join(WORK_DIR, 'workflows', job.id, name);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'file not found' });
  res.setHeader('Content-Type', name.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4');
  res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
  fs.createReadStream(p).pipe(res);
});


// ---------- portfolio management service (Phase B) ----------
// Serves the AI-powered Portfolio Builder for generative artists.
// Resilient storage: writes hit the database when available and always keep
// an in-memory mirror; reads prefer the database and fall back to memory.
const memPortfolios = new Map(); // id -> portfolio row
const memArtworks = new Map();   // id -> artwork row

async function pfSave(p) {
  memPortfolios.set(p.id, p);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO portfolios (id, key, title, description, artist, published, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET title=$3, description=$4, artist=$5, published=$6, updated_at=$8',
      [p.id, p.key, p.title, p.description || null, p.artist || null, p.published, p.created_at, p.updated_at]
    );
  } catch (e) { console.error('portfolio persist failed:', e.message); }
}

async function pfList(key) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM portfolios WHERE key = $1 ORDER BY created_at DESC', [key]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('portfolio list failed:', e.message); }
  }
  return [...memPortfolios.values()].filter(p => p.key === key).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

async function pfGet(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM portfolios WHERE id = $1', [id]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('portfolio get failed:', e.message); }
  }
  return memPortfolios.get(id) || null;
}

async function pfDelete(id) {
  memPortfolios.delete(id);
  for (const [aid, a] of [...memArtworks]) if (a.portfolio_id === id) memArtworks.delete(aid);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM artworks WHERE portfolio_id = $1', [id]); await pool.query('DELETE FROM portfolios WHERE id = $1', [id]); }
    catch (e) { console.error('portfolio delete failed:', e.message); }
  }
}

async function awSave(a) {
  memArtworks.set(a.id, a);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO artworks (id, portfolio_id, key, title, description, image_url, prompt, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET title=$4, description=$5, image_url=$6',
      [a.id, a.portfolio_id, a.key, a.title, a.description || null, a.image_url, a.prompt || null, a.created_at]
    );
  } catch (e) { console.error('artwork persist failed:', e.message); }
}

async function awList(portfolioId) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM artworks WHERE portfolio_id = $1 ORDER BY created_at DESC', [portfolioId]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('artwork list failed:', e.message); }
  }
  return [...memArtworks.values()].filter(a => a.portfolio_id === portfolioId).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

async function awGet(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM artworks WHERE id = $1', [id]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('artwork get failed:', e.message); }
  }
  return memArtworks.get(id) || null;
}

async function awDelete(id) {
  memArtworks.delete(id);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM artworks WHERE id = $1', [id]); }
    catch (e) { console.error('artwork delete failed:', e.message); }
  }
}

app.post('/v1/portfolios', async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'title is required' });
  const now = new Date().toISOString();
  const p = {
    id: crypto.randomUUID(), key: req.apiKey, title,
    description: String(b.description || '').slice(0, 2000),
    artist: String(b.artist || '').slice(0, 120) || null,
    published: !!b.published, created_at: now, updated_at: now,
  };
  await pfSave(p);
  res.status(201).json({ ...p, artworks_url: '/v1/portfolios/' + p.id + '/artworks', gallery_hint: 'PATCH with {"published": true} then share /gallery/' + p.id });
});

app.get('/v1/portfolios', async (req, res) => {
  res.json({ portfolios: await pfList(req.apiKey) });
});

app.get('/v1/portfolios/:id', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || p.key !== req.apiKey) return res.status(404).json({ error: 'portfolio not found' });
  const artworks = await awList(p.id);
  res.json({ ...p, artworks: artworks.map(a => ({ id: a.id, title: a.title, description: a.description, image_url: a.image_url, prompt: a.prompt, created_at: a.created_at })) });
});

app.patch('/v1/portfolios/:id', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || p.key !== req.apiKey) return res.status(404).json({ error: 'portfolio not found' });
  const b = req.body || {};
  if (b.title !== undefined) p.title = String(b.title).trim().slice(0, 120) || p.title;
  if (b.description !== undefined) p.description = String(b.description).slice(0, 2000);
  if (b.artist !== undefined) p.artist = String(b.artist).slice(0, 120) || null;
  if (b.published !== undefined) p.published = !!b.published;
  p.updated_at = new Date().toISOString();
  await pfSave(p);
  res.json({ ...p, gallery_url: p.published ? '/gallery/' + p.id : null });
});

app.delete('/v1/portfolios/:id', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || p.key !== req.apiKey) return res.status(404).json({ error: 'portfolio not found' });
  await pfDelete(p.id);
  res.json({ deleted: true, id: p.id });
});

app.post('/v1/portfolios/:id/artworks', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || p.key !== req.apiKey) return res.status(404).json({ error: 'portfolio not found' });
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 160);
  if (!title) return res.status(400).json({ error: 'title is required' });
  let imageUrl = null, prompt = null;
  if (b.image_url) {
    if (!/^https:\/\//.test(String(b.image_url))) return res.status(400).json({ error: 'image_url must be https' });
    imageUrl = String(b.image_url);
  } else {
    // generate via the media engine (metered inline: the path is dynamic)
    const { used } = await getUsage(req.apiKey);
    if (used >= FREE_MONTHLY_LIMIT) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
    const gen = b.generate && typeof b.generate === 'object' ? b.generate : {};
    const gp = {
      prompt: gen.prompt || b.prompt || String(title),
      preset: gen.preset || b.preset || null,
      width: gen.width || b.width, height: gen.height || b.height,
      model: gen.model || null, seed: gen.seed || b.seed || null,
      baseUrl: reqBase(req),
    };
    try { const out = await wfImage(gp); imageUrl = out.url; prompt = out.prompt; }
    catch (e) { return res.status(400).json({ error: e.message }); }
    await incrUsage(req.apiKey);
    res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - 1));
  }
  const a = {
    id: crypto.randomUUID(), portfolio_id: p.id, key: req.apiKey, title,
    description: String(b.description || '').slice(0, 1000),
    image_url: imageUrl, prompt, created_at: new Date().toISOString(),
  };
  await awSave(a);
  res.status(201).json(a);
});

app.delete('/v1/portfolios/:id/artworks/:aid', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || p.key !== req.apiKey) return res.status(404).json({ error: 'portfolio not found' });
  const a = await awGet(req.params.aid);
  if (!a || a.portfolio_id !== p.id) return res.status(404).json({ error: 'artwork not found' });
  await awDelete(a.id);
  res.json({ deleted: true, id: a.id });
});

// public shareable gallery — no API key required, published portfolios only
// self-heal: when a published gallery is visited, any artwork still pointing at the
// retired free provider is regenerated in the background (needs Cloudflare config).
const galleryRepair = new Map(); // artwork id -> true while queued/in flight
async function repairGalleryImages(artworks, req) {
  if (!cfReady) return;
  const todo = artworks.filter(a => a.image_url && a.image_url.indexOf('pollinations.ai') !== -1 && !galleryRepair.has(a.id));
  if (!todo.length) return;
  todo.forEach(a => galleryRepair.set(a.id, true));
  const base = reqBase(req);
  (async () => {
    for (const a of todo) {
      try {
        const out = await generateImage({ prompt: a.prompt || a.title, baseUrl: base });
        await awSave({ ...a, image_url: out.url });
        console.log('gallery repair: regenerated artwork ' + a.id);
      } catch (e) {
        console.error('gallery repair failed for artwork ' + a.id + ':', e.message);
        galleryRepair.delete(a.id); // allow retry on the next visit
      }
    }
  })();
}

app.get('/gallery/:id', async (req, res) => {
  const p = await pfGet(req.params.id);
  if (!p || !p.published) return res.status(404).send('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#0E2A2B;color:#F3ECDA;text-align:center;padding:60px 20px"><h2>Gallery not found</h2><p style="color:#8FB3B0">This portfolio is private or does not exist.</p></body></html>');
  const artworks = await awList(p.id);
  repairGalleryImages(artworks, req);
  const cards = artworks.map(a => `<figure style="margin:0;background:#143B3C;border:1px solid #1E4344;border-radius:12px;overflow:hidden"><img src="${a.image_url}" alt="${a.title.replace(/"/g, '&quot;')}" loading="lazy" style="width:100%;display:block;aspect-ratio:1;object-fit:cover"><figcaption style="padding:12px"><strong style="color:#F3ECDA;font-size:.95rem">${a.title}</strong>${a.description ? `<div style="color:#8FB3B0;font-size:.8rem;margin-top:4px">${a.description}</div>` : ''}</figcaption></figure>`).join('\n') || '<p style="color:#8FB3B0">No artworks yet.</p>';
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${p.title} — Portfolio</title>
<meta property="og:title" content="${p.title}">
<meta property="og:description" content="${p.artist ? p.artist + ' — ' : ''}${p.title}">
<style>
body{margin:0;font-family:system-ui,sans-serif;background:#0E2A2B;color:#F3ECDA}
.wrap{max-width:1080px;margin:0 auto;padding:40px 20px}
h1{color:#C9A96A;margin:0 0 6px;font-size:2rem}
.artist{color:#8FB3B0;margin:0 0 8px}
.desc{color:#D8CBAF;max-width:640px;margin:0 auto 28px;line-height:1.6}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:20px}
.foot{margin-top:40px;color:#5E8280;font-size:.8rem}
.foot a{color:#C9A96A;text-decoration:none}
</style></head><body><div class="wrap">
<h1>${p.title}</h1>
${p.artist ? `<p class="artist">by ${p.artist}</p>` : ''}
${p.description ? `<p class="desc">${p.description}</p>` : ''}
<div class="grid">${cards}</div>
<p class="foot">Powered by <a href="/">Studio API</a> — Al-Haqq Digital</p>
</div></body></html>`);
});

// ---------- game logic service (Phase C) ----------
// Serves the Game Prototype Builder: branching narrative projects with
// scenes, player choices, and AI-generated scene art. Same resilient
// storage pattern as portfolios (database + in-memory mirror).
const memGames = new Map();  // id -> game row
const memScenes = new Map(); // id -> scene row

function gmCleanChoices(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const c of raw.slice(0, 6)) {
    if (!c || typeof c !== 'object') continue;
    const label = String(c.label || '').trim().slice(0, 120);
    if (!label) continue;
    out.push({ label, target: c.target ? String(c.target).slice(0, 80) : null, outcome: String(c.outcome || '').slice(0, 300) });
  }
  return out;
}

async function gmSave(g) {
  memGames.set(g.id, g);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO game_projects (id, key, title, genre, description, start_scene, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET title=$3, genre=$4, description=$5, start_scene=$6, updated_at=$8',
      [g.id, g.key, g.title, g.genre || null, g.description || null, g.start_scene || null, g.created_at, g.updated_at]
    );
  } catch (e) { console.error('game persist failed:', e.message); }
}

async function gmList(key) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM game_projects WHERE key = $1 ORDER BY created_at DESC', [key]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('game list failed:', e.message); }
  }
  return [...memGames.values()].filter(g => g.key === key).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

async function gmGet(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM game_projects WHERE id = $1', [id]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('game get failed:', e.message); }
  }
  return memGames.get(id) || null;
}

async function gmDelete(id) {
  memGames.delete(id);
  for (const [sid, s] of [...memScenes]) if (s.game_id === id) memScenes.delete(sid);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM game_scenes WHERE game_id = $1', [id]); await pool.query('DELETE FROM game_projects WHERE id = $1', [id]); }
    catch (e) { console.error('game delete failed:', e.message); }
  }
}

async function scSave(s) {
  memScenes.set(s.id, s);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO game_scenes (id, game_id, key, title, narrative, choices, image_url, prompt, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO UPDATE SET title=$4, narrative=$5, choices=$6, image_url=$7, prompt=$8, updated_at=$10',
      [s.id, s.game_id, s.key, s.title, s.narrative, JSON.stringify(s.choices || []), s.image_url || null, s.prompt || null, s.created_at, s.updated_at]
    );
  } catch (e) { console.error('scene persist failed:', e.message); }
}

async function scList(gameId) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM game_scenes WHERE game_id = $1 ORDER BY created_at', [gameId]);
      if (r.rowCount) return r.rows.map(row => ({ ...row, choices: row.choices || [] }));
    } catch (e) { console.error('scene list failed:', e.message); }
  }
  return [...memScenes.values()].filter(s => s.game_id === gameId).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
}

async function scGet(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM game_scenes WHERE id = $1', [id]);
      if (r.rowCount) return { ...r.rows[0], choices: r.rows[0].choices || [] };
    } catch (e) { console.error('scene get failed:', e.message); }
  }
  const s = memScenes.get(id);
  return s ? { ...s, choices: s.choices || [] } : null;
}

async function scDelete(id) {
  memScenes.delete(id);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM game_scenes WHERE id = $1', [id]); }
    catch (e) { console.error('scene delete failed:', e.message); }
  }
}

app.post('/v1/games', async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'title is required' });
  const now = new Date().toISOString();
  const g = {
    id: crypto.randomUUID(), key: req.apiKey, title,
    genre: String(b.genre || '').slice(0, 60) || null,
    description: String(b.description || '').slice(0, 2000),
    start_scene: null, created_at: now, updated_at: now,
  };
  await gmSave(g);
  res.status(201).json({ ...g, scenes_url: '/v1/games/' + g.id + '/scenes', story_map_url: '/v1/games/' + g.id + '/story-map' });
});

app.get('/v1/games', async (req, res) => {
  res.json({ games: await gmList(req.apiKey) });
});

app.get('/v1/games/:id', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  res.json({ ...g, scenes: await scList(g.id) });
});

app.patch('/v1/games/:id', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const b = req.body || {};
  if (b.title !== undefined) g.title = String(b.title).trim().slice(0, 120) || g.title;
  if (b.genre !== undefined) g.genre = String(b.genre).slice(0, 60) || null;
  if (b.description !== undefined) g.description = String(b.description).slice(0, 2000);
  if (b.start_scene !== undefined) {
    if (b.start_scene === null) g.start_scene = null;
    else {
      const s = await scGet(String(b.start_scene));
      if (!s || s.game_id !== g.id) return res.status(400).json({ error: 'start_scene must be a scene id in this game' });
      g.start_scene = s.id;
    }
  }
  g.updated_at = new Date().toISOString();
  await gmSave(g);
  res.json(g);
});

app.delete('/v1/games/:id', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  await gmDelete(g.id);
  res.json({ deleted: true, id: g.id });
});

app.post('/v1/games/:id/scenes', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 160);
  const narrative = String(b.narrative || '').trim().slice(0, 4000);
  if (!title) return res.status(400).json({ error: 'title is required' });
  if (!narrative) return res.status(400).json({ error: 'narrative is required' });
  const now = new Date().toISOString();
  const s = {
    id: crypto.randomUUID(), game_id: g.id, key: req.apiKey, title, narrative,
    choices: gmCleanChoices(b.choices), image_url: null, prompt: null,
    created_at: now, updated_at: now,
  };
  await scSave(s);
  if (!g.start_scene) { g.start_scene = s.id; g.updated_at = now; await gmSave(g); }
  res.status(201).json({ ...s, note: g.start_scene === s.id ? 'this is the start scene' : undefined });
});

app.get('/v1/games/:id/scenes', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  res.json({ scenes: await scList(g.id) });
});

app.patch('/v1/games/:id/scenes/:sid', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const s = await scGet(req.params.sid);
  if (!s || s.game_id !== g.id) return res.status(404).json({ error: 'scene not found' });
  const b = req.body || {};
  if (b.title !== undefined) s.title = String(b.title).trim().slice(0, 160) || s.title;
  if (b.narrative !== undefined) s.narrative = String(b.narrative).trim().slice(0, 4000) || s.narrative;
  if (b.choices !== undefined) s.choices = gmCleanChoices(b.choices);
  s.updated_at = new Date().toISOString();
  await scSave(s);
  res.json(s);
});

app.delete('/v1/games/:id/scenes/:sid', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const s = await scGet(req.params.sid);
  if (!s || s.game_id !== g.id) return res.status(404).json({ error: 'scene not found' });
  await scDelete(s.id);
  if (g.start_scene === s.id) {
    const remaining = await scList(g.id);
    g.start_scene = remaining.length ? remaining[0].id : null;
    g.updated_at = new Date().toISOString();
    await gmSave(g);
  }
  res.json({ deleted: true, id: s.id, start_scene_now: g.start_scene });
});

// generate a visual asset for a scene; the scene narrative feeds the prompt
app.post('/v1/games/:id/scenes/:sid/assets', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const s = await scGet(req.params.sid);
  if (!s || s.game_id !== g.id) return res.status(404).json({ error: 'scene not found' });
  const b = req.body || {};
  const { used } = await getUsage(req.apiKey);
  if (used >= FREE_MONTHLY_LIMIT) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
  const prompt = String(b.prompt || s.title + (s.narrative ? ' — ' + s.narrative.slice(0, 200) : ''));
  try {
    const out = await wfImage({ prompt, preset: b.preset || null, width: b.width, height: b.height, model: b.model || null, seed: b.seed || null, baseUrl: reqBase(req) });
    s.image_url = out.url;
    s.prompt = out.prompt;
    s.updated_at = new Date().toISOString();
    await scSave(s);
    await incrUsage(req.apiKey);
    res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - 1));
    res.json({ scene_id: s.id, title: s.title, image_url: s.image_url, prompt: s.prompt, width: out.width, height: out.height });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// branching map: nodes, edges, unresolved choice targets, unreachable scenes
app.get('/v1/games/:id/story-map', async (req, res) => {
  const g = await gmGet(req.params.id);
  if (!g || g.key !== req.apiKey) return res.status(404).json({ error: 'game not found' });
  const scenes = await scList(g.id);
  const byId = new Map(scenes.map(s => [s.id, s]));
  const nodes = scenes.map(s => ({ id: s.id, title: s.title, start: s.id === g.start_scene, has_art: !!s.image_url }));
  const edges = [];
  const unresolved = [];
  for (const s of scenes) {
    for (const c of s.choices || []) {
      if (!c.target) { edges.push({ from: s.id, label: c.label, to: null }); continue; }
      if (!byId.has(c.target)) { unresolved.push({ scene: s.id, choice: c.label, target: c.target }); continue; }
      edges.push({ from: s.id, label: c.label, to: c.target });
    }
  }
  // reachability from the start scene
  const reachable = new Set();
  const walk = (id) => {
    if (reachable.has(id) || !byId.has(id)) return;
    reachable.add(id);
    for (const c of (byId.get(id).choices || [])) if (c.target) walk(c.target);
  };
  if (g.start_scene) walk(g.start_scene);
  const unreachable = scenes.filter(s => !reachable.has(s.id)).map(s => ({ id: s.id, title: s.title }));
  res.json({ game_id: g.id, start_scene: g.start_scene, nodes, edges, unresolved_targets: unresolved, unreachable_scenes: unreachable });
});

// ---------- madrasa classroom service (Phase D) ----------
// Teacher dashboards for the Huruuf game: classes, students, and
// per-letter progress. Teachers own their class; students join with
// a class code and every quiz answer is logged. Reports power the
// parent WhatsApp progress cards.
const memClasses = new Map();  // id -> class
const memStudents = new Map(); // id -> student
const memProgress = [];       // {id, student_id, key, letter, correct, ts}

function mdCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no confusables (I,L,O,0,1)
  let c = '';
  for (let i = 0; i < 6; i++) c += abc[Math.random() * abc.length | 0];
  return c;
}

async function mdSaveClass(c) {
  memClasses.set(c.id, c);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO madrasa_classes (id, key, name, code, teacher, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET name=$3, teacher=$5',
      [c.id, c.key, c.name, c.code, c.teacher || null, c.created_at]
    );
  } catch (e) { console.error('class persist failed:', e.message); }
}

async function mdClassById(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM madrasa_classes WHERE id = $1', [id]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('class get failed:', e.message); }
  }
  return memClasses.get(id) || null;
}

async function mdClassByCode(code) {
  const up = String(code || '').trim().toUpperCase();
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM madrasa_classes WHERE code = $1', [up]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('code lookup failed:', e.message); }
  }
  return [...memClasses.values()].find(c => c.code === up) || null;
}

async function mdClassesFor(key) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM madrasa_classes WHERE key = $1 ORDER BY created_at DESC', [key]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('class list failed:', e.message); }
  }
  return [...memClasses.values()].filter(c => c.key === key);
}

async function mdDeleteClass(id) {
  memClasses.delete(id);
  for (const [sid, s] of [...memStudents]) if (s.class_id === id) { memStudents.delete(sid); }
  for (let i = memProgress.length - 1; i >= 0; i--) { /* keep rows; students gone */ }
  if (pool && !dbBroken) {
    try {
      await pool.query('DELETE FROM madrasa_progress WHERE student_id IN (SELECT id FROM madrasa_students WHERE class_id = $1)', [id]);
      await pool.query('DELETE FROM madrasa_students WHERE class_id = $1', [id]);
      await pool.query('DELETE FROM madrasa_classes WHERE id = $1', [id]);
    } catch (e) { console.error('class delete failed:', e.message); }
  }
}

async function mdSaveStudent(s) {
  memStudents.set(s.id, s);
  if (!pool || dbBroken) return;
  try {
    await pool.query(
      'INSERT INTO madrasa_students (id, class_id, key, name, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$4',
      [s.id, s.class_id, s.key, s.name, s.created_at]
    );
  } catch (e) { console.error('student persist failed:', e.message); }
}

async function mdStudentsOfClass(classId) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM madrasa_students WHERE class_id = $1 ORDER BY name', [classId]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('student list failed:', e.message); }
  }
  return [...memStudents.values()].filter(s => s.class_id === classId).sort((a, b) => a.name.localeCompare(b.name));
}

async function mdStudentById(id) {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT * FROM madrasa_students WHERE id = $1', [id]);
      if (r.rowCount) return r.rows[0];
    } catch (e) { console.error('student get failed:', e.message); }
  }
  return memStudents.get(id) || null;
}

async function mdDeleteStudent(id) {
  memStudents.delete(id);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM madrasa_progress WHERE student_id = $1', [id]); await pool.query('DELETE FROM madrasa_students WHERE id = $1', [id]); }
    catch (e) { console.error('student delete failed:', e.message); }
  }
}

async function mdLogProgress(studentId, key, letter, correct) {
  const row = { id: crypto.randomUUID(), student_id: studentId, key, letter, correct, ts: new Date().toISOString() };
  memProgress.push(row);
  if (!pool || dbBroken) return row;
  try {
    await pool.query('INSERT INTO madrasa_progress (id, student_id, key, letter, correct, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [row.id, row.student_id, row.key, row.letter, row.correct, row.ts]);
  } catch (e) { console.error('progress persist failed:', e.message); }
  return row;
}

async function mdProgressOfStudents(studentIds) {
  if (!studentIds.length) return [];
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT student_id, letter, correct, created_at FROM madrasa_progress WHERE student_id = ANY($1) ORDER BY created_at', [studentIds]);
      if (r.rowCount) return r.rows;
    } catch (e) { console.error('progress read failed:', e.message); }
  }
  return memProgress.filter(p => studentIds.includes(p.student_id));
}

// create a class (teacher)
app.post('/v1/classes', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: 'name is required' });
  const now = new Date().toISOString();
  let c = { id: crypto.randomUUID(), key: req.apiKey, name, code: mdCode(), teacher: String(b.teacher || '').trim().slice(0, 80) || null, created_at: now };
  // avoid code collisions
  for (let i = 0; i < 5 && await mdClassByCode(c.code); i++) c.code = mdCode();
  await mdSaveClass(c);
  res.status(201).json({ ...c, students_url: '/v1/classes/' + c.id, report_url: '/v1/classes/' + c.id + '/report', join_hint: 'Students enter this code in the Huruuf game: ' + c.code });
});

app.get('/v1/classes', async (req, res) => {
  const classes = await mdClassesFor(req.apiKey);
  const out = [];
  for (const c of classes) out.push({ ...c, student_count: (await mdStudentsOfClass(c.id)).length });
  res.json({ classes: out });
});

app.get('/v1/classes/:id', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  res.json({ ...c, students: await mdStudentsOfClass(c.id) });
});

app.patch('/v1/classes/:id', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  const b = req.body || {};
  if (b.name !== undefined) c.name = String(b.name).trim().slice(0, 100) || c.name;
  if (b.teacher !== undefined) c.teacher = String(b.teacher).trim().slice(0, 80) || null;
  await mdSaveClass(c);
  res.json(c);
});

app.delete('/v1/classes/:id', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  await mdDeleteClass(c.id);
  res.json({ deleted: true, id: c.id });
});

// add a student (teacher)
app.post('/v1/classes/:id/students', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  const name = String((req.body || {}).name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'name is required' });
  const s = { id: crypto.randomUUID(), class_id: c.id, key: req.apiKey, name, created_at: new Date().toISOString() };
  await mdSaveStudent(s);
  res.status(201).json(s);
});

app.delete('/v1/classes/:id/students/:sid', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  const s = await mdStudentById(req.params.sid);
  if (!s || s.class_id !== c.id) return res.status(404).json({ error: 'student not found' });
  await mdDeleteStudent(s.id);
  res.json({ deleted: true, id: s.id });
});

// student joins from the Huruuf game with the class code + their name.
// re-joining with the same name returns the same student (case-insensitive).
app.post('/v1/join', async (req, res) => {
  const b = req.body || {};
  const c = await mdClassByCode(b.code);
  if (!c) return res.status(404).json({ error: 'class code not found — ask your teacher' });
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'name is required' });
  const students = await mdStudentsOfClass(c.id);
  let s = students.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!s) {
    s = { id: crypto.randomUUID(), class_id: c.id, key: req.apiKey, name, created_at: new Date().toISOString() };
    await mdSaveStudent(s);
  }
  res.json({ student_id: s.id, student_name: s.name, class_id: c.id, class_name: c.name, teacher: c.teacher });
});

// log one quiz answer (student browser, high volume — never metered)
app.post('/v1/students/:sid/progress', async (req, res) => {
  const s = await mdStudentById(req.params.sid);
  if (!s) return res.status(404).json({ error: 'student not found — rejoin with your class code' });
  const b = req.body || {};
  const letter = String(b.letter || '').trim().slice(0, 4);
  if (!letter) return res.status(400).json({ error: 'letter is required' });
  const correct = !!b.correct;
  const row = await mdLogProgress(s.id, req.apiKey, letter, correct);
  res.status(201).json({ logged: true, student_id: s.id, letter, correct, ts: row.ts });
});

// teacher report: per-student and per-letter stats for the whole class
app.get('/v1/classes/:id/report', async (req, res) => {
  const c = await mdClassById(req.params.id);
  if (!c || c.key !== req.apiKey) return res.status(404).json({ error: 'class not found' });
  const students = await mdStudentsOfClass(c.id);
  const progress = await mdProgressOfStudents(students.map(s => s.id));
  const byStudent = new Map(students.map(s => [s.id, { c: 0, w: 0, letters: new Map(), last: null }]));
  for (const p of progress) {
    const st = byStudent.get(p.student_id);
    if (!st) continue;
    if (p.correct) st.c++; else st.w++;
    const L = st.letters.get(p.letter) || { c: 0, w: 0 };
    if (p.correct) L.c++; else L.w++;
    st.letters.set(p.letter, L);
    st.last = p.created_at || p.ts;
  }
  const report = students.map(s => {
    const st = byStudent.get(s.id);
    const attempts = st.c + st.w;
    const accuracy = attempts ? Math.round(st.c * 100 / attempts) : null;
    const letters = {};
    let mastered = 0, weak = [];
    for (const [ch, L] of st.letters) {
      const a = L.c + L.w, acc = Math.round(L.c * 100 / a);
      letters[ch] = { attempts: a, correct: L.c, wrong: L.w, accuracy: acc };
      if (a >= 2 && acc >= 75) mastered++;
      else if (a >= 2 && acc < 50) weak.push(ch);
    }
    return { id: s.id, name: s.name, attempts, correct: st.c, wrong: st.w, accuracy, mastered, weak_letters: weak.slice(0, 5), letters, last_active: st.last };
  });
  const totals = report.reduce((t, r) => ({ attempts: t.attempts + r.attempts, correct: t.correct + r.correct }), { attempts: 0, correct: 0 });
  res.json({ class: { id: c.id, name: c.name, code: c.code, teacher: c.teacher }, student_count: students.length, totals: { ...totals, accuracy: totals.attempts ? Math.round(totals.correct * 100 / totals.attempts) : null }, students: report });
});


// ---------- Masjid Answer service ----------
// Multi-developer: every mosque is owned by the x-api-key that registered it.
// Isolation: a key can only see/touch mosques it created (foreign keys get 404, not 403,
// so the very existence of another developer's mosque is never revealed).

const memoryMosques = new Map();        // id -> mosque (used when DB is unreachable)
const memoryAnnouncements = [];         // {id, mosque_id, key, text, created_at}

async function mSave(mosque) {
  if (pool && !dbBroken) {
    try { await pool.query('INSERT INTO masjid_mosques (id, key, mosque_name, city, whatsapp_admin_phone, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [mosque.id, mosque.key, mosque.mosqueName, mosque.city, mosque.whatsappAdminPhone || null, mosque.created_at]); return; }
    catch (e) { lastDbError = e.message; console.error('mosque save failed:', e.message); }
  }
  memoryMosques.set(mosque.id, mosque);
}

async function mGet(id) {
  if (pool && !dbBroken) {
    try { const r = await pool.query('SELECT * FROM masjid_mosques WHERE id = $1', [id]); if (r.rowCount) return r.rows[0]; }
    catch (e) { lastDbError = e.message; console.error('mosque read failed:', e.message); }
  }
  return memoryMosques.get(id) || null;
}

async function annSave(a) {
  if (pool && !dbBroken) {
    try { await pool.query('INSERT INTO masjid_announcements (id, mosque_id, key, text, created_at) VALUES ($1,$2,$3,$4,$5)', [a.id, a.mosque_id, a.key, a.text, a.created_at]); return; }
    catch (e) { lastDbError = e.message; console.error('announcement save failed:', e.message); }
  }
  memoryAnnouncements.push(a);
}

async function annList(mosqueId) {
  if (pool && !dbBroken) {
    try { const r = await pool.query('SELECT id, text, created_at FROM masjid_announcements WHERE mosque_id = $1 ORDER BY created_at DESC LIMIT 10', [mosqueId]); return r.rows; }
    catch (e) { lastDbError = e.message; console.error('announcement read failed:', e.message); }
  }
  return memoryAnnouncements.filter(a => a.mosque_id === mosqueId).slice(-10).reverse().map(a => ({ id: a.id, text: a.text, created_at: a.created_at }));
}

// owner check: mosque must exist AND belong to the calling key; otherwise uniform 404
async function ownMosque(id, key) {
  const m = await mGet(id);
  if (!m || m.key !== key) return null;
  return m;
}

// hourly rate limit for /v1/masjid/answer: 20 per key per hour
const MASJID_ANSWER_HOURLY = 20;
const masjidAnswerRate = new Map(); // key -> { hour, count }
function masjidRate(key) {
  const hour = new Date().toISOString().slice(0, 13);
  const r = masjidAnswerRate.get(key);
  if (!r || r.hour !== hour) { masjidAnswerRate.set(key, { hour, count: 1 }); return { ok: true, count: 1, limit: MASJID_ANSWER_HOURLY }; }
  r.count += 1;
  return { ok: r.count <= MASJID_ANSWER_HOURLY, count: r.count, limit: MASJID_ANSWER_HOURLY };
}

const ILM_API_URL = (process.env.ILM_API_URL || 'https://ilm-api.vercel.app').replace(/\/$/, '');
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MASJID_SYSTEM_PROMPT = "You are a mosque community assistant. Answer briefly and warmly in simple Ghanaian English. Use only the provided prayer times and announcements as facts. Never issue religious rulings or fatwas — refer fiqh questions to a qualified scholar.";

app.post('/v1/masjid/register', async (req, res) => {
  const b = req.body || {};
  const mosqueName = String(b.mosqueName || '').trim().slice(0, 160);
  const city = String(b.city || '').trim().slice(0, 80);
  const whatsappAdminPhone = String(b.whatsappAdminPhone || '').trim().slice(0, 32) || null;
  if (!mosqueName || !city) return res.status(400).json({ error: 'mosqueName and city are required' });
  const mosque = {
    id: 'msj_' + crypto.randomUUID(), key: req.apiKey,
    mosqueName, city, whatsappAdminPhone,
    created_at: new Date().toISOString(),
  };
  await mSave(mosque);
  res.status(201).json({ mosqueId: mosque.id, mosqueName, city, whatsappAdminPhone, created_at: mosque.created_at, notice: 'Keep this mosqueId. Only this API key can announce or answer for it.' });
});

app.post('/v1/masjid/announce', async (req, res) => {
  const b = req.body || {};
  const mosqueId = String(b.mosqueId || '').trim();
  const text = String(b.text || '').trim().slice(0, 1000);
  if (!mosqueId || !text) return res.status(400).json({ error: 'mosqueId and text are required' });
  const m = await ownMosque(mosqueId, req.apiKey);
  if (!m) return res.status(404).json({ error: 'mosque not found' });
  const a = { id: 'ann_' + crypto.randomUUID(), mosque_id: mosqueId, key: req.apiKey, text, created_at: new Date().toISOString() };
  await annSave(a);
  res.status(201).json({ announcementId: a.id, mosqueId, text, created_at: a.created_at });
});

app.post('/v1/masjid/answer', async (req, res) => {
  const b = req.body || {};
  const mosqueId = String(b.mosqueId || '').trim();
  const question = String(b.question || '').trim().slice(0, 1000);
  if (!mosqueId || !question) return res.status(400).json({ error: 'mosqueId and question are required' });
  const m = await ownMosque(mosqueId, req.apiKey);
  if (!m) return res.status(404).json({ error: 'mosque not found' });

  const rate = masjidRate(req.apiKey);
  if (!rate.ok) return res.status(429).json({ error: 'Rate limit: ' + MASJID_ANSWER_HOURLY + ' answer calls per hour per key. Try again next hour.', used_this_hour: rate.count, limit: rate.limit });

  // a. prayer times from the Ilm API (keyless endpoint; ILM_API_KEY sent when present)
  let prayerTimes = null;
  const ilmHeaders = { 'User-Agent': 'StudioAPI/1.0' };
  if (process.env.ILM_API_KEY) ilmHeaders['x-api-key'] = process.env.ILM_API_KEY;
  try {
    const r = await fetch(ILM_API_URL + '/v1/prayer-times?city=' + encodeURIComponent(m.city) + '&method=MuslimWorldLeague', { headers: ilmHeaders });
    const d = await r.json().catch(() => ({}));
    if (r.ok) prayerTimes = d;
  } catch (e) { console.error('ilm prayer-times failed:', e.message); }

  // b. this mosque's stored announcements
  const anns = await annList(mosqueId);

  // c. Groq LLM — note: gpt-oss models reject a top-level "system" param; pass it as a system-role message
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.status(503).json({ error: 'Server not configured: GROQ_API_KEY env var missing on the server. Contact the operator.' });
  // this endpoint counts as 2 uses: the auth middleware already added 1 (METERED), add the second here —
  // but only once we know the LLM will actually be attempted
  await incrUsage(req.apiKey);
  const factBlock =
    'Mosque: ' + m.mosqueName + ', ' + m.city + '\n' +
    'Prayer times for today (from the Ilm API): ' + JSON.stringify(prayerTimes) + '\n' +
    'Recent announcements from this mosque (newest first): ' + (anns.length ? anns.map(a => a.text).join(' | ') : 'none yet') + '\n\n' +
    'Community member question: ' + question;
  let answer = null, groqErr = null;
  for (let attempt = 0; attempt < 2 && !answer; attempt++) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'system', content: MASJID_SYSTEM_PROMPT }, { role: 'user', content: factBlock }],
          temperature: 0.5, max_tokens: 500,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((d.error && d.error.message) || 'Groq request failed');
      answer = d.choices[0].message.content;
    } catch (e) { groqErr = e.message; }
  }
  if (!answer) return res.status(502).json({ error: 'Answer generation failed: ' + groqErr });

  res.json({ answer, sources: { prayerTimes, announcementsUsed: anns.map(a => ({ id: a.id, text: a.text, created_at: a.created_at })) } });
});

// ---------- AI Movie orchestrator (Phase F) ----------
// POST /v1/movie/create — one pipeline that chains the API's own capabilities:
//   1. Script  — Groq LLM splits the story into scenes (or accepts caller scenes)
//   2. Images  — Pollinations, one still per scene, shared seed for consistency
//   3. Animate — real image-to-video (Replicate/fal) per scene, Ken Burns fallback
//   4. Narrate — edge-tts narration per scene
//   5. Subs    — WebVTT timed to actual narration lengths
//   6. Assemble— ffmpeg: scene clips + narration + soft subtitles -> one MP4
// Heavy pipeline: counts as MOVIE_USAGE_COST uses against the monthly limit and
// is rate-limited to MOVIE_DAILY_LIMIT creates per key per day. Movies are
// owned by the key that created them; only that key can fetch them.
// New endpoints only — existing endpoints are untouched.

const MOVIE_USAGE_COST = parseInt(process.env.MOVIE_USAGE_COST) || 20;
const MOVIE_STORYBOARD_COST = parseInt(process.env.MOVIE_STORYBOARD_COST) || 4;
const MOVIE_HIGH_COST = parseInt(process.env.MOVIE_HIGH_COST) || 30;
const MOVIE_DAILY_LIMIT = parseInt(process.env.MOVIE_DAILY_LIMIT) || 40;
const OWNER_API_KEY = (process.env.OWNER_API_KEY || '').trim();
const isOwnerKey = (key) => !!OWNER_API_KEY && String(key || '') === OWNER_API_KEY;
const MOVIE_MAX_SCENES = parseInt(process.env.MOVIE_MAX_SCENES) || 12;
const MOVIE_DIR = path.join(WORK_DIR, 'movies'); // WORK_DIR=/data on Render (persistent disk)
const MOVIE_DRAFT_DAILY_LIMIT = parseInt(process.env.MOVIE_DRAFT_DAILY_LIMIT) || 200;
const MOVIE_DRAFT_TTL_HOURS = parseInt(process.env.MOVIE_DRAFT_TTL_HOURS) || 168; // 7 days
const MOVIE_DRAFT_COST = parseInt(process.env.MOVIE_DRAFT_COST) || 1;
const MOVIE_RESHOOT_COST = parseInt(process.env.MOVIE_RESHOOT_COST) || 1;
fs.mkdirSync(MOVIE_DIR, { recursive: true });

const memoryMovies = new Map(); // id -> movie (mirror; primary store when DB is unreachable)
const movieDayRate = new Map(); // key -> { day, count } (memory fallback for the daily limit)

// bulk usage increment for heavy endpoints (the auth middleware charges 1 per
// METERED route; /v1/movie/create is not METERED — the whole cost is charged here,
// only after validation and rate checks pass)
async function addUsage(key, n) {
  const month = currentMonth();
  if (pool && !dbBroken) {
    try {
      await pool.query('INSERT INTO api_usage (key, month, count) VALUES ($1, $2, $3) ON CONFLICT (key, month) DO UPDATE SET count = api_usage.count + $3', [key, month, n]);
      return;
    } catch (e) { lastDbError = e.message; if (isFatalDbError(e)) dbBroken = true; console.error('usage bulk incr failed, falling back to memory:', e.message); }
  }
  const u = memoryUsage.get(key);
  const base = u && u.month === month ? u.count : 0;
  memoryUsage.set(key, { month, count: base + n });
}

// daily create limit: 3 movies per key per day (counts DB rows when available)
function movieToday() { return new Date().toISOString().slice(0, 10); }
async function movieDailyUsed(key) {
  const day = movieToday();
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT COUNT(*)::int AS n FROM movies WHERE key = $1 AND created_at >= $2', [key, day + 'T00:00:00Z']);
      return { day, count: r.rows[0].n };
    } catch (e) { lastDbError = e.message; console.error('movie daily count failed:', e.message); }
  }
  const mr = movieDayRate.get(key);
  return { day, count: mr && mr.day === day ? mr.count : 0 };
}
function movieDailyIncr(key) {
  const day = movieToday();
  const mr = movieDayRate.get(key);
  movieDayRate.set(key, mr && mr.day === day ? { day, count: mr.count + 1 } : { day, count: 1 });
}

// persistent storage: DB row (same resilient pattern as portfolios/workflows) + memory mirror
async function mvSave(m) {
  memoryMovies.set(m.id, m);
  if (pool && !dbBroken) {
    try {
      await pool.query(
        `INSERT INTO movies (id, key, title, status, error, aspect_ratio, language, style, narrator_voice, duration, scenes, render, continuity, assembly_stale, resume_count, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
         ON CONFLICT (id) DO UPDATE SET status=$4, error=$5, duration=$10, scenes=$11, render=$12, continuity=$13, assembly_stale=$14, resume_count=$15, updated_at=NOW()`,
        [m.id, m.key, m.title, m.status, m.error || null, m.aspect, m.language, m.style || null,
         m.narratorVoice || null, m.duration || null, JSON.stringify(m.scenes || []),
         m.render ? JSON.stringify(m.render) : null, m.continuity || null,
         m.assemblyStale === true, Number(m.resumeCount) || 0, m.createdAt]);
      return;
    } catch (e) { lastDbError = e.message; console.error('movie save failed:', e.message); }
  }
}

async function mvGetDb(id) {
  if (!pool || dbBroken) return null;
  try {
    const r = await pool.query('SELECT * FROM movies WHERE id = $1', [id]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    return {
      id: row.id, key: row.key, title: row.title, status: row.status, error: row.error,
      aspect: row.aspect_ratio, language: row.language, style: row.style,
      narratorVoice: row.narrator_voice, duration: row.duration, scenes: row.scenes || [],
      render: row.render || null, continuity: row.continuity || null,
      assemblyStale: row.assembly_stale === true, resumeCount: Number(row.resume_count) || 0,
      createdAt: row.created_at, restored: true
    };
  } catch (e) { console.error('movie db read failed:', e.message); }
  return null;
}

// owner check: movie must exist AND belong to the calling key; uniform 404 otherwise
async function mvOwn(id, key) {
  const m = memoryMovies.get(id) || await mvGetDb(id);
  if (!m || m.key !== key) return null;
  return m;
}

// generic retry-once helper (each pipeline step retries once on failure)
async function retryOnce(fn, waitMs) {
  try { return await fn(); } catch (e) {
    await new Promise(r => setTimeout(r, waitMs || 2000));
    return await fn();
  }
}

// ---------- content guard: respectful Islamic content standard ----------
// Never depict prophets, companions of the Prophet, angels, God, or other sacred
// figures. Matched prompts are replaced with silhouette visuals (and calligraphy
// is the preset alternative) so the pipeline keeps running without depicting them.
const SACRED_FIGURE_RE = /\b(prophets?|muhammad|mohammed|mohamed|mahomet|rasul|rasool|messenger\s+of\s+(?:allah|god)|nabi|isa|jesus|christ|musa|moses|ibrahim|abraham|nuh|noah|yusuf|joseph|yunus|jonah|dawud|david|sulaiman|solomon|maryam|mary|sahaba|sahabah|companions?\s+of\s+the\s+prophet|companions|abu\s+bakr|umar|uthman|ali|aisha|fatimah?|khadijah?|bilal|hamza|hasan|hussein|husayn|jibril|gabriel|malaikah?|angels?|god(?:s|dess)?|deity|divine\s+(?:figure|being))\b/gi;

function contentGuard(prompt) {
  const hits = String(prompt).match(SACRED_FIGURE_RE);
  if (!hits) return { prompt: String(prompt), applied: false };
  const cleaned = String(prompt).replace(SACRED_FIGURE_RE, 'distant silhouetted figures, faces obscured, backlit');
  return { prompt: cleaned + ', respectful depiction, no faces of sacred figures', applied: true, replaced: [...new Set(hits.map(h => h.toLowerCase()))] };
}

// ---------- director mode: a prompt becomes an editable shot list ----------
// Nothing here renders anything. The point is the approval gate: the caller sees
// and edits the shots before a single provider credit is spent.
const memoryDrafts = new Map();

async function mvDraftSave(d) {
  memoryDrafts.set(d.id, d);
  if (pool && !dbBroken) {
    try {
      await pool.query('INSERT INTO movie_drafts (id, key, prompt, draft, created_at) VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (id) DO UPDATE SET draft = EXCLUDED.draft', [d.id, d.key, d.prompt, JSON.stringify(d.draft)]);
      return;
    } catch (e) { lastDbError = e.message; console.error('draft save failed:', e.message); }
  }
}

async function mvDraftGet(id, key) {
  const mem = memoryDrafts.get(id);
  if (mem && mem.key === key) {
    const age = Date.now() - Date.parse(mem.createdAt || 0);
    if (!isFinite(age) || age < MOVIE_DRAFT_TTL_HOURS * 3600e3) return mem;
    memoryDrafts.delete(id);
  }
  if (!pool || dbBroken) return null;
  try {
    const r = await pool.query('SELECT * FROM movie_drafts WHERE id = $1', [id]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    if (row.key !== key) return null; // another key's draft is a 404, never a 403
    return { id: row.id, key: row.key, prompt: row.prompt, draft: row.draft, createdAt: row.created_at };
  } catch (e) { console.error('draft read failed:', e.message); return null; }
}

async function mvDraftDelete(id) {
  memoryDrafts.delete(id);
  if (!pool || dbBroken) return;
  try { await pool.query('DELETE FROM movie_drafts WHERE id = $1', [id]); }
  catch (e) { console.error('draft delete failed:', e.message); }
}

async function mvDraftDailyUsed(key) {
  const day = movieToday();
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT COUNT(*)::int AS n FROM movie_drafts WHERE key = $1 AND created_at >= $2', [key, day + 'T00:00:00Z']);
      return { day, count: r.rows[0].n };
    } catch (e) { console.error('draft daily count failed:', e.message); }
  }
  return { day, count: [...memoryDrafts.values()].filter(d => d.key === key && String(d.createdAt || '').slice(0, 10) === day).length };
}

// drafts are cheap to make and cheap to forget
async function mvDraftsSweep() {
  const cutoff = Date.now() - MOVIE_DRAFT_TTL_HOURS * 3600e3;
  for (const [id, d] of memoryDrafts) {
    const age = Date.now() - Date.parse(d.createdAt || 0);
    if (!isFinite(age) || age > MOVIE_DRAFT_TTL_HOURS * 3600e3) memoryDrafts.delete(id);
  }
  if (!pool || dbBroken) return;
  try { await pool.query('DELETE FROM movie_drafts WHERE created_at < NOW() - make_interval(hours => $1)', [MOVIE_DRAFT_TTL_HOURS]); }
  catch (e) { console.error('draft sweep failed:', e.message); }
}

// director mode LLM plumbing lives in lib/director-llm.js so it can be tested
// without a network; these wrappers supply the server's key, model and moods
const { groqChatJson: groqChatJsonRaw, groqMovieDraft: groqMovieDraftRaw } = require('./lib/director-llm');
const { spokenLine, castMap } = require('./lib/voices');
const { castOf, vttToSrt, scriptCsv, scriptMarkdown, packageFor } = require('./lib/deliverables');
const { verticalPlan, trailerPlan, trailerDuration } = require('./lib/recuts');

function groqChatJson(messages, opts) {
  return groqChatJsonRaw(messages, Object.assign({ apiKey: process.env.GROQ_API_KEY, model: GROQ_MODEL, moods: MOVIE_MOODS }, opts));
}

async function groqMovieDraft(prompt, o) {
  return groqMovieDraftRaw(prompt, Object.assign({ apiKey: process.env.GROQ_API_KEY, model: GROQ_MODEL, moods: MOVIE_MOODS, maxScenes: MOVIE_MAX_SCENES }, o));
}

// ---------- step 1: script (Groq LLM, same client as the Masjid service) ----------
async function groqMovieScenes(story, style, language, maxScenes) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY is not configured on the server (needed when scenes are not provided)');
  const target = Math.min(Math.max(4, Math.ceil(story.length / 400)), maxScenes);
  const sys =
    'You are a film director and script writer. Split the given story into about ' + target + ' cinematic scenes (never more than ' + maxScenes + '). ' +
    'Reply with ONLY a JSON object of the form {"scenes":[{"id":"s1","visualPrompt":"...","narrationText":"..."}]}. ' +
    'visualPrompt: one sentence describing the action, PLUS a consistent visual description of the main characters (appearance, clothing) and the setting that is repeated in every scene so all scenes look consistent. ' +
    'NEVER depict prophets, companions of the Prophet, angels, God, or any sacred religious figures — describe such characters only as distant silhouettes with faces obscured, or replace them with calligraphy or landscape visuals. ' +
    'Keep every proper noun exactly as the story spells it — people, places, creatures, titles. If the story says "Kwaaku Ananse", every scene says "Kwaaku Ananse"; never shorten it to Ananse or Anansi, and never invent a different spelling. ' + 'narrationText: SPOKEN lines, 1-2 sentences written in ' + language + ', at most 24 words. Write how people talk: contractions, plain words, uneven sentence lengths, and direct dialogue as "Name: what they say" when a character speaks. No narrator cliches, no trait stacking, no describing what the picture already shows. ';
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: 'Story: ' + story + (style ? '\nOverall visual style: ' + style : '') }];
  let parsed = null, lastErr = null;
  // attempt 1: JSON mode; attempt 2 (fallback): plain completion (in case JSON mode is rejected)
  let rawText = null;
  for (const useJson of [false, true]) {
    try {
      // budget the answer by shot count: a 5-shot list is short JSON, not a novel
      const body = { model: GROQ_MODEL, messages, temperature: 0.6, max_tokens: Math.min(6000, 1500 + Math.max(1, target) * 300) };
      // gpt-oss reasons before it answers, and that reasoning is billed against
      // max_tokens: an empty answer with finish_reason "length" is the usual result
      if (/gpt-oss/i.test(String(GROQ_MODEL))) body.reasoning_effort = 'low';
      if (useJson) body.response_format = { type: 'json_object' };
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' },
        body: JSON.stringify(body)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((d.error && d.error.message) || 'Groq request failed');
      const txt = (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
      if (!txt) throw new Error('the model returned nothing (finish_reason ' + ((d.choices && d.choices[0] && d.choices[0].finish_reason) || 'unknown') + ')');
      rawText = txt;
      parsed = parseLooseJson(txt);
      if (parsed && !Array.isArray(parsed.scenes) && Array.isArray(parsed)) parsed = { scenes: parsed };
      if (parsed && parsed.scenes && !Array.isArray(parsed.scenes) && parsed.scenes.scenes) parsed = parsed.scenes;
      if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length) return parsed.scenes;
      throw new Error('script JSON could not be parsed');
    } catch (e) { lastErr = e; }
  }
  // last resort: hand the prose back and ask for the JSON alone
  if (rawText) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' },
        body: JSON.stringify({
          model: GROQ_MODEL, temperature: 0,
          messages: [
            { role: 'system', content: 'Convert the message into ONLY this JSON shape: {"scenes":[{"id":"s1","visualPrompt":"...","narrationText":"..."}]}. No prose, no code fences.' },
            { role: 'user', content: String(rawText).slice(0, 4000) }
          ],
          max_tokens: Math.min(2400, 600 + Math.max(1, target) * 180)
        })
      });
      const d = await r.json().catch(() => ({}));
      const fixed = parseLooseJson(d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content);
      if (fixed && Array.isArray(fixed.scenes) && fixed.scenes.length) return fixed.scenes;
    } catch (e) { lastErr = e; }
  }
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' },
      body: JSON.stringify({ model: 'llama-3.3-70b-versatile', messages, temperature: 0.6, max_tokens: Math.min(6000, 1500 + Math.max(1, target) * 300) })
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      const alt = parseLooseJson(d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content);
      if (alt && Array.isArray(alt.scenes) && alt.scenes.length) return alt.scenes;
      if (alt && Array.isArray(alt)) return alt;
    }
  } catch (e) { lastErr = e; }
  throw new Error((lastErr ? lastErr.message : 'script generation failed') + (rawText ? ' | model said: ' + String(rawText).replace(/\s+/g, ' ').slice(0, 160) : ' | model said nothing'));
}

function normalizeScriptScenes(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, MOVIE_MAX_SCENES).map((s, i) => ({
    id: String((s && (s.id || s.ID)) || ('s' + (i + 1))).slice(0, 12),
    shot: String((s && (s.shot || s.framing)) || '').trim().slice(0, 40) || null,
    visualPrompt: String((s && (s.visualPrompt || s.visual_prompt || s.prompt)) || '').trim().slice(0, 600),
    narrationText: String((s && (s.narrationText || s.narration_text || s.narration || s.text)) || '').trim().split(/\s+/).slice(0, 120).join(' ').slice(0, 600),
    imageUrl: (s && s.image && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(s.image))) ? String(s.image) : null
  })).filter(s => s.visualPrompt || s.narrationText || s.imageUrl);
}

// ---------- step 2: scene images (Pollinations, shared seed for consistency) ----------
async function mvFetchImage(url, dest) {
  const attempt = async () => {
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 StudioAPI/1.0' } });
    if (!resp.ok) {
      const e = new Error('image fetch failed: ' + resp.status);
      e.status = resp.status;
      if (resp.status === 402 || resp.status === 429) {
        // Pollinations rate-limit body: "Retry after 11s" — honor it (fallback 5s)
        let ms = 5000;
        try {
          const body = await resp.clone().json();
          const m = String((body.error && body.error.message) || body.message || '').match(/retry after (\d+)s/i);
          if (m) ms = (parseInt(m[1]) + 1) * 1000;
        } catch (e2) {}
        e.waitMs = Math.min(ms, 60000);
      }
      throw e;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!buf.length) throw new Error('image fetch returned an empty body');
    fs.writeFileSync(dest, buf);
  };
  let tries = 0;
  for (;;) {
    try { return await attempt(); } catch (e) {
      tries++;
      const rateLimited = e.status === 402 || e.status === 429;
      const serverError = e.status >= 500;
      // rate limit: up to 4 tries honoring the provider's retry-after;
      // transient 5xx: 3 tries 5s apart; other failures: retry once
      const maxTries = rateLimited ? 4 : (serverError ? 3 : 2);
      if (tries >= maxTries) throw e;
      const wait = e.waitMs || (rateLimited ? 5000 : (serverError ? 5000 : 2000));
      console.log('movie image fetch failed (' + e.status + '), retry ' + tries + '/' + (maxTries - 1) + ' in ' + Math.round(wait / 1000) + 's: ' + e.message);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

// ---------- step 3: animate (real i2v with the same model registry; Ken Burns fallback) ----------
function movieI2VProviders() {
  const p = [];
  if (process.env.REPLICATE_API_TOKEN) p.push('replicate');
  if (process.env.FAL_KEY) p.push('fal');
  return p;
}

async function movieI2VClip(imageUrl, prompt, duration, onTick) {
  const providers = movieI2VProviders();
  let candidates = I2V_MODELS.filter(m => providers.includes(m.provider));
  if (I2V_DEFAULT_ORDER.length === 1) {
    const pref = I2V_DEFAULT_ORDER[0];
    candidates.sort((a, b) => (a.key === pref ? -1 : 0) - (b.key === pref ? -1 : 0));
  }
  let videoUrl = null, usedModel = null, lastErr = null;
  for (const entry of candidates) {
    try {
      if (entry.provider === 'replicate') {
        const pred = await replicateStart(entry, entry.build(imageUrl, prompt, duration));
        for (let i = 0; i < 150; i++) {
          const st = await replicatePoll(pred);
          if (st.status === 'succeeded') { videoUrl = extractVideoUrl(st.output); break; }
          if (st.status === 'failed' || st.status === 'canceled') throw new Error('prediction failed: ' + (st.error || 'unknown'));
          if (onTick) onTick();
          await new Promise(rs => setTimeout(rs, 5000));
        }
      } else {
        const q = await falStart(entry, entry.build(imageUrl, prompt, duration));
        const result = await falResult(q);
        videoUrl = extractVideoUrl(result);
      }
      if (!videoUrl) throw new Error('provider returned no video URL');
      usedModel = entry.provider + ':' + entry.model;
      break;
    } catch (e) {
      lastErr = e;
      console.error('movie i2v attempt failed (' + entry.provider + '/' + entry.model + '):', e.message);
      if ([401, 402, 403].includes(e.status)) break; // auth/billing errors won't fix by switching model
    }
  }
  if (!videoUrl) throw new Error(lastErr ? lastErr.message : 'all i2v models failed');
  return { videoUrl, model: usedModel };
}

// A still becomes footage by moving the camera, not by sliding it. One zoompan
// gives every shot the same centred push, which reads as a slideshow; here each
// shot gets an eased move and its own direction, so a cut changes the framing
// the way a second camera setup would. Everything stays single-threaded and
// ultrafast because this box has 512MB and assembly already lives close to it.
const CAMERA_MOVES = [
  { name: 'push-right', z0: 1.03, z1: 1.26, dx: 0.075, dy: 0 },
  { name: 'pull-left', z0: 1.26, z1: 1.02, dx: -0.075, dy: 0 },
  { name: 'truck-right', z0: 1.14, z1: 1.19, dx: -0.10, dy: 0 },
  { name: 'tilt-up', z0: 1.12, z1: 1.20, dx: 0, dy: 0.085 },
  { name: 'diagonal-in', z0: 1.03, z1: 1.24, dx: 0.06, dy: -0.05 },
  { name: 'settle-down', z0: 1.22, z1: 1.10, dx: -0.05, dy: 0.06 }
];

function cameraMoveFor(seed) {
  const t = String(seed == null ? '' : seed);
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return CAMERA_MOVES[h % CAMERA_MOVES.length];
}

async function movieKenBurns(imgPath, outPath, duration, W, H, seed) {
  const FPS = 30;
  const N = Math.max(1, Math.round(duration * FPS));
  const move = cameraMoveFor(seed === undefined ? imgPath : seed);
  const OVER = 1.45; // overscan so a drift never shows an edge
  const SW = Math.round(W * OVER), SH = Math.round(H * OVER);
  // eased progress: cosine in-out, no visible start or stop jolt
  const p = '(1-cos(PI*on/' + N + '))/2';
  const zoom = '(' + move.z0.toFixed(4) + '+(' + (move.z1 - move.z0).toFixed(4) + ')*' + p + ')';
  const dx = Math.round(move.dx * W);
  const dy = Math.round(move.dy * H);
  const x = 'iw/2-(iw/zoom/2)' + (dx ? '+' + dx + '*' + p : '');
  const y = 'ih/2-(ih/zoom/2)' + (dy ? '+' + dy + '*' + p : '');
  const vf = [
    'scale=' + SW + ':' + SH + ':force_original_aspect_ratio=increase',
    'crop=' + SW + ':' + SH,
    "zoompan=z='" + zoom + "':x='" + x + "':y='" + y + "':d=1:s=" + W + 'x' + H + ':fps=' + FPS,
    // a hint of lens falloff and grain: the two things that most separate
    // "photo being scrolled" from "camera rolling"
    'vignette=PI/4.6',
    'noise=alls=4:allf=t',
    'format=yuv420p'
  ];
  await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-filter_threads', '1', '-loop', '1', '-framerate', String(FPS),
    '-t', String(duration), '-i', imgPath, '-vf', vf.join(','), '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1', '-pix_fmt', 'yuv420p', outPath],
    { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
  movieKenBurns.lastMove = move.name;
}

// ---------- step 5: subtitles (WebVTT timed to narration length) ----------
function vttTimestamp(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60), ms = Math.round((s - Math.floor(s)) * 1000);
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return p(h) + ':' + p(m) + ':' + p(sec) + '.' + p(ms, 3);
}
/** "Kofi: one more seam" is read by a voice, but a caption shows only what is said. */
const { captionText } = require('./lib/captions');
const { normalizeBrand, brandCardFilters } = require('./lib/brand');
const { parseLooseJson } = require('./lib/loose-json');
const { applyCast, castToBible, castFromBible, normalizeCast } = require('./lib/cast-lock');

function buildVtt(cues) {
  return 'WEBVTT\n\n' + cues.map((c, i) =>
    (i + 1) + '\n' + vttTimestamp(c.start) + ' --> ' + vttTimestamp(c.end) + '\n' + String(c.text).replace(/\r?\n/g, ' ')
  ).join('\n\n') + '\n';
}

function movieLangCode(language) {
  const l = String(language || '').toLowerCase();
  if (/arab|^ar\b/.test(l)) return 'ar';
  if (/fran|french|^fr\b/.test(l)) return 'fr';
  return 'en';
}
function movieDefaultVoice(language) {
  return movieLangCode(language) === 'ar' ? 'ar-SA-HamedNeural' : 'en-US-GuyNeural';
}

// ---------- spec upgrades: retries, character seeds, mood music, job queue, boot resume ----------
// retry up to N attempts with a wait between (Pollinations-friendly)
async function retryAsync(fn, attempts, waitMs) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

// deterministic seed from text (character block -> same seed every scene)
function movieSeedFromText(t) {
  let h = 7;
  for (const c of String(t || 'x')) h = (h * 31 + c.charCodeAt(0)) % 1000000;
  return h;
}

// extract one fixed CHARACTER & SETTING block from the story (age, build,
// clothing colors, one distinctive feature, setting) for visual consistency
async function groqCharacterBlock(story, title) {
  const key = process.env.GROQ_API_KEY;
  if (!key || !story) return null;
  try {
    const sys = 'Extract the visual identity of this film for consistent AI image generation. ' +
      'Describe the main character(s): age, build, clothing colors, ONE distinctive feature, plus the setting. ' +
      'One short paragraph, max 60 words, no names of real or sacred figures. Reply with ONLY the paragraph.';
    const body = { model: GROQ_MODEL, messages: [{ role: 'system', content: sys }, { role: 'user', content: (title ? 'Title: ' + title + '. ' : '') + 'Story: ' + String(story).slice(0, 4000) }], temperature: 0.4, max_tokens: 200 };
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' }, body: JSON.stringify(body)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return null;
    const t = String((d.choices && d.choices[0] && d.choices[0].message.content) || '').trim();
    return t ? t.slice(0, 400) : null;
  } catch (e) { return null; }
}

// One entry per person, not one paragraph for everyone: a lone shot must not be
// told about the other characters, and episode two has to start from the same faces.
async function groqCast(story, title) {
  const key = process.env.GROQ_API_KEY;
  if (!key || !story) return [];
  try {
    const sys = 'List the reusable visual identities for this film. Reply with ONLY JSON: ' +
      '{"cast":[{"name":"...","description":"..."}]}. One entry per named character that speaks or appears. ' +
      'description: age, build, clothing colours and ONE distinctive feature, max 30 words, no real or sacred figures. ' +
      'Use the names exactly as the story spells them.';
    const body = { model: GROQ_MODEL, messages: [{ role: 'system', content: sys }, { role: 'user', content: (title ? 'Title: ' + title + '. ' : '') + 'Story: ' + String(story).slice(0, 3000) }], temperature: 0.3, max_tokens: 900 };
    if (/gpt-oss/i.test(String(GROQ_MODEL))) body.reasoning_effort = 'low';
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' }, body: JSON.stringify(body)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return [];
    const parsed = parseLooseJson(d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content);
    return normalizeCast(parsed && parsed.cast);
  } catch (e) { return []; }
}

async function seriesAppendCast(key, seriesId, line) {
  if (!line || !pool) return;
  try {
    await pool.query('UPDATE series SET bible = COALESCE(bible, \'\') || $1 WHERE id = $2 AND key = $3', ['\n' + line, seriesId, key]);
  } catch (e) { console.error('series cast save failed:', e.message); }
}

// ---------- bundled mood music (royalty-free by construction: synthesized) ----------
// 5 royalty-free beds in <WORK_DIR>/movies/assets/music/<mood>.mp3, generated
// on demand with ffmpeg. Replace the files with any royalty-free track of the
// same name to use real music instead.
const MOVIE_MOODS = ['ambient', 'nasheed', 'dramatic', 'calm', 'upbeat'];
const musicTrackCache = new Map(); // mood -> {promise}
function ensureMusicTracks(mood) {
  const m = MOVIE_MOODS.includes(String(mood || '')) ? String(mood) : 'calm';
  const dir = path.join(MOVIE_DIR, 'assets', 'music');
  const p = path.join(dir, m + '.mp3');
  if (fs.existsSync(p)) return Promise.resolve(p);
  if (!musicTrackCache.has(m)) {
    musicTrackCache.set(m, (async () => {
      fs.mkdirSync(dir, { recursive: true });
      const synth = {
        ambient: ['-f','lavfi','-t','40','-i','sine=frequency=110:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=165:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=220:sample_rate=44100','-filter_complex','[0:a][1:a][2:a]amix=inputs=3:normalize=0,tremolo=f=0.25:d=0.35,volume=0.25,afade=t=in:st=0:d=3,afade=t=out:st=37:d=3[a]','-map','[a]'],
        nasheed: ['-f','lavfi','-t','40','-i','sine=frequency=196:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=294:sample_rate=44100','-f','lavfi','-t','40','-i','anoisesrc=color=brown:sample_rate=44100:amplitude=0.5','-filter_complex','[2:a]lowpass=f=180,tremolo=f=2:d=1,volume=0.7[drum];[0:a][1:a]amix=inputs=2:normalize=0,tremolo=f=0.5:d=0.3,volume=0.16[hum];[hum][drum]amix=inputs=2:normalize=0,alimiter=limit=0.9,afade=t=in:st=0:d=3,afade=t=out:st=37:d=3[a]','-map','[a]'],
        dramatic: ['-f','lavfi','-t','40','-i','sine=frequency=55:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=65.41:sample_rate=44100','-f','lavfi','-t','40','-i','anoisesrc=color=pink:sample_rate=44100:amplitude=0.4','-filter_complex','[2:a]lowpass=f=300,tremolo=f=1.5:d=1,volume=0.5[pulse];[0:a][1:a]amix=inputs=2:normalize=0,tremolo=f=0.2:d=0.5,volume=0.35[drone];[drone][pulse]amix=inputs=2:normalize=0,alimiter=limit=0.9,afade=t=in:st=0:d=2,afade=t=out:st=38:d=2[a]','-map','[a]'],
        calm: ['-f','lavfi','-t','40','-i','sine=frequency=261.63:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=329.63:sample_rate=44100','-filter_complex','[0:a][1:a]amix=inputs=2:normalize=0,tremolo=f=0.15:d=0.25,volume=0.2,lowpass=f=2000,afade=t=in:st=0:d=4,afade=t=out:st=36:d=4[a]','-map','[a]'],
        upbeat: ['-f','lavfi','-t','40','-i','sine=frequency=220:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=277.18:sample_rate=44100','-f','lavfi','-t','40','-i','sine=frequency=329.63:sample_rate=44100','-f','lavfi','-t','40','-i','anoisesrc=color=white:sample_rate=44100:amplitude=0.25','-filter_complex','[3:a]highpass=f=2000,tremolo=f=4:d=1,volume=0.25[tick];[0:a][1:a][2:a]amix=inputs=3:normalize=0,tremolo=f=5:d=0.4,volume=0.22[chord];[chord][tick]amix=inputs=2:normalize=0,alimiter=limit=0.9,afade=t=in:st=0:d=2,afade=t=out:st=38:d=2[a]','-map','[a]']
      }[m];
      await execFileAsync('ffmpeg', ['-y', '-v', 'error'].concat(synth, ['-c:a', 'libmp3lame', '-b:a', '128k', p]), { maxBuffer: 1024 * 1024 * 10, timeout: 120000 });
      return p;
    })().catch(e => { musicTrackCache.delete(m); throw e; }));
  }
  return musicTrackCache.get(m);
}

// ---------- sequential background worker: one movie job at a time ----------
// protects free-tier quotas (Pollinations 1 image/45s per IP, ffmpeg CPU)
const movieQueue = [];
let movieBusy = false;
function movieEnqueue(name, fn) {
  return new Promise(resolve => {
    movieQueue.push({ name, fn, resolve });
    movieQueueDrain();
  });
}
async function movieQueueDrain() {
  if (movieBusy) return;
  movieBusy = true;
  try {
    while (movieQueue.length) {
      const job = movieQueue.shift();
      try { await job.fn(); } catch (e) { console.error('movie job failed (' + job.name + '):', e.message); }
      job.resolve();
    }
  } finally { movieBusy = false; }
}

// boot resume: re-queue unfinished movies; per-step files on disk are reused
async function resumeUnfinishedMovies() {
  mvDraftsSweep().catch(() => {});
  if (!pool || dbBroken) return;
  try {
    const r = await pool.query("SELECT id FROM movies WHERE status IN ('queued','scripting','processing','dubbing','assembling') AND created_at > NOW() - INTERVAL '2 days' ORDER BY created_at ASC");
    if (!r.rowCount) return;
    console.log('movie resume: ' + r.rowCount + ' unfinished job(s), re-queueing');
    for (const row of r.rows) {
      const m = await mvGetDb(row.id);
      if (!m) continue;
      if (!Array.isArray(m.scenes) || !m.scenes.length) {
        // created but never started (the instance died first) and nothing to resume from
        m.status = 'failed';
        m.error = 'this film never started rendering and kept no shots; create it again';
        await mvSave(m);
        console.error('movie ' + row.id + ' had no shots to resume; marked failed');
        continue;
      }
      m.baseUrl = process.env.PUBLIC_BASE_URL || ('http://localhost:' + PORT);
      // a film that keeps dying on the platform must stop re-queueing forever
      m.resumeCount = (m.resumeCount || 0) + 1;
      if (m.resumeCount > 3) {
        m.status = 'failed';
        m.error = 'render kept being interrupted (the instance restarted ' + (m.resumeCount - 1) + ' times); nothing was lost, retry the film';
        await mvSave(m); // resumeCount now persists, so this film stops coming back
        console.error('movie ' + m.id + ' gave up after ' + m.resumeCount + ' resumes');
        continue;
      }
      await mvSave(m); // persist the bump, or a crash loop would resume for ever
      m.status = 'queued'; m.step = 'images'; m.currentScene = 0; m.totalScenes = m.scenes.length; m.progress = 5;
      await mvSave(m);
      movieEnqueue('resume:' + m.id, async () => {
        try {
          // reuse the stills that already rendered (imageSourceUrl is public and
          // still fetchable) and replay the original render options, so a resumed
          // film keeps its music, captions and chained shots instead of quietly
          // coming back plainer than the one that was ordered.
          const ro = m.render || {};
          await runMoviePipeline(m, {
            story: null,
            providedScenes: m.scenes.map(s => ({ ...s, image: s.imageSourceUrl || s.image || null, imageUrl: null })),
            language: m.language, style: m.style, rate: ro.rate || '+0%',
            W: m.aspect === '16:9' ? 1280 : 1080, H: m.aspect === '16:9' ? 720 : 1920,
            musicUrl: ro.musicUrl || null, musicVolume: ro.musicVolume, burnSubtitles: !!ro.burnSubtitles,
            titleCard: !!ro.titleCard, musicMood: ro.musicMood || null, crossfade: ro.crossfade !== false,
            continuity: m.continuity || 'chained',
            resume: true
          });
        } catch (e) { console.error('movie resume failed (' + m.id + '):', e.message); }
      });
    }
  } catch (e) { console.error('movie resume scan failed:', e.message); }
}

// ---------- stage 5-6 (shared by the pipeline and the retry endpoint) ----------
const MOVIE_CAP_FONT = fs.existsSync('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf') ? '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' : FONT;

function movieSceneFiles(dir, i) {
  return { clip: path.join(dir, 'clip' + i + '.mp4'), narr: path.join(dir, 'narr' + i + '.mp3'), img: path.join(dir, 'scene' + i + '.jpg') };
}

// recompute per-scene segment durations from the assets on disk (scene length =
// max(clip, narration) + small beat); returns the VTT cues
async function computeSceneDurations(movie, dir, included, overlap, titleShift) {
  const ov = overlap || 0; // seconds trimmed at every boundary (crossfade)
  const shift = titleShift ? (2.5 - ov) : 0; // title card plays before the first scene
  const durs = [], cues = [], starts = [];
  let cursor = shift;
  for (const i of included) {
    const sc = movie.scenes[i];
    const f = movieSceneFiles(dir, i);
    const clipDur = await mediaDuration(f.clip).catch(() => 5);
    const narrDur = fs.existsSync(f.narr) ? await mediaDuration(f.narr).catch(() => 0) : 0;
    const segDur = Math.max(clipDur, narrDur) + (narrDur ? 0.3 : 0);
    sc.duration = Math.round(segDur * 100) / 100;
    sc.assembled = true;
    starts.push(cursor);
    // the speaker's name is casting metadata, not something a viewer reads on screen
    if (sc.narration) cues.push({ start: cursor, end: cursor + segDur - ov, text: captionText(sc.narration) });
    cursor += segDur - ov;
  }
  return { cues, starts, total: cursor + ov };
}

// hard-sub captions for players that ignore soft subtitle tracks (e.g. WhatsApp)
// Note: DejaVu has no Arabic glyphs — use the soft mov_text track + VTT for Arabic.
function burnedCaptionFilters(text, W) {
  const size = Math.max(30, Math.round(W / 22));
  const maxChars = Math.floor((W - 140) / (size * 0.55));
  const words = String(text).trim().split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (t.length > maxChars && cur) { lines.push(cur); cur = w; } else cur = t;
  }
  if (cur) lines.push(cur);
  const shown = lines.slice(0, 3).map(l => escDrawtext(l));
  const out = [];
  shown.forEach((ln, idx) => {
    const y = 'h*0.88-' + Math.round((shown.length - 1 - idx) * size * 1.4);
    out.push('drawtext=fontfile=' + MOVIE_CAP_FONT + ":text='" + ln + "':fontcolor=white:fontsize=" + size + ":x=(w-text_w)/2:y=" + y + ":box=1:boxcolor=black@0.55:boxborderw=14");
  });
  return out;
}

// assemble: optional title card -> per-scene segments (clip + narration, video
// padded to audio, optional burned captions) -> concat -> optional music bed
// with narration ducking -> soft mov_text subtitles -> final.mp4
// One cast per film: every named speaker gets their own voice, stable across
// shots and re-shoots, so two characters never come out sounding the same.
const voiceCasts = new Map();
function castForMovie(movie) {
  if (voiceCasts.has(movie.id)) return voiceCasts.get(movie.id);
  const texts = (movie.scenes || []).map(s => s.narrationText || s.narration).filter(Boolean);
  const cast = castMap(texts, movie.narratorVoice, movie.language);
  voiceCasts.set(movie.id, cast);
  if (voiceCasts.size > 200) voiceCasts.delete(voiceCasts.keys().next().value);
  return cast;
}

// ---------- brand kit: the card every film ends on ----------
const memoryBrands = new Map();

async function brandSave(key, brand) {
  memoryBrands.set(key, brand);
  if (pool && !dbBroken) {
    try {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS brand_settings (key TEXT PRIMARY KEY, brand JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`
      );
      await pool.query(
        'INSERT INTO brand_settings (key, brand, updated_at) VALUES ($1,$2,NOW()) ON CONFLICT (key) DO UPDATE SET brand = EXCLUDED.brand, updated_at = NOW()',
        [key, JSON.stringify(brand)]
      );
    } catch (e) { lastDbError = e.message; console.error('brand save failed, memory only:', e.message); }
  }
  return brand;
}

async function brandGet(key) {
  const mem = memoryBrands.get(key);
  if (mem) return mem;
  if (!pool || dbBroken) return null;
  try {
    const r = await pool.query('SELECT brand FROM brand_settings WHERE key = $1', [key]);
    if (!r.rowCount) return null;
    return normalizeBrand(r.rows[0].brand);
  } catch (e) {
    if (!/does not exist/i.test(String(e.message))) console.error('brand read failed:', e.message);
    return null;
  }
}

/**
 * Blur the film's last frame, print the shop on it, and glue it to the end.
 * A card that fails must never cost the callers their film, so the body is
 * returned untouched on any error.
 */
// Which fonts this host actually has decides whether the card can be drawn.
const FONT_CANDIDATES = {
  serifBold: ['/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf', '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSerif-Bold.ttf', '/usr/share/fonts/dejavu/DejaVuSerif-Bold.ttf'],
  sansBold: ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf', '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf'],
  sans: ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf']
};
let fontProbe = null;
function hostFonts() {
  if (fontProbe) return fontProbe;
  const out = {};
  const { execFileSync } = require('child_process');
  for (const [slot, paths] of Object.entries(FONT_CANDIDATES)) {
    out[slot] = paths.find(f => { try { return fs.existsSync(f); } catch (e) { return false; } }) || null;
  }
  // last resort: ask fontconfig, which knows paths the list above may miss
  if (!out.sans || !out.sansBold || !out.serifBold) {
    const ask = (q) => { try { return execFileSync('fc-match', ['-f', '%{file}', q], { timeout: 5000 }).toString().trim() || null; } catch (e) { return null; } };
    out.serifBold = out.serifBold || ask('serif:bold');
    out.sansBold = out.sansBold || ask('sans:bold');
    out.sans = out.sans || ask('sans');
  }
  fontProbe = out;
  return out;
}

async function appendBrandCard(dir, brand, W, H, bodyPath) {
  const clean = normalizeBrand(brand);
  if (!clean) return { path: bodyPath, applied: false, error: 'no brand kit' };
  const fonts = hostFonts();
  const frame = path.join(dir, 'brand-frame.png');
  // the card has to be frame-identical to the film or the copy-join refuses it
  let rate = '30';
  try {
    const probed = await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', bodyPath], { timeout: 20000 });
    const r = String(probed.stdout || '').trim();
    if (/^\d+\/\d+$/.test(r)) rate = r;
  } catch (e) {}
  const card = path.join(dir, 'brand-card.mp4');
  const merged = path.join(dir, 'branded.mp4');
  try {
    await execFileAsync('ffmpeg', ['-y', '-sseof', '-0.4', '-i', bodyPath, '-frames:v', '1', frame],
      { maxBuffer: 1024 * 1024 * 10, timeout: 60 * 1000 });
    if (!fs.existsSync(frame)) return { path: bodyPath, applied: false, error: 'could not grab the last frame' };
    await execFileAsync('ffmpeg', ['-y', '-loop', '1', '-t', String(clean.seconds), '-i', frame,
      '-f', 'lavfi', '-t', String(clean.seconds), '-i', 'anullsrc=r=44100:cl=stereo',
      '-filter_complex', '[0:v]' + brandCardFilters(clean, W, H, fonts).join(',') + ',format=yuv420p[v]',
      // encoded exactly like the scenes so the two can be joined without a re-encode:
      // a second full pass is what pushed this box over its memory and restarted it
      '-map', '[v]', '-map', '1:a', '-r', rate, '-threads', '1', '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-b:a', '128k', card],
      { maxBuffer: 1024 * 1024 * 10, timeout: 5 * 60 * 1000 });
    const cardList = path.join(dir, 'brand-list.txt');
    fs.writeFileSync(cardList, "file '" + bodyPath.replace(/'/g, "'\\''") + "'\nfile '" + card.replace(/'/g, "'\\''") + "'\n");
    try {
      await execFileAsync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', cardList, '-c', 'copy', merged],
        { maxBuffer: 1024 * 1024 * 10, timeout: 3 * 60 * 1000 });
    } finally { try { fs.unlinkSync(cardList); } catch (e) {} }
    if (!fs.existsSync(merged) || fs.statSync(merged).size < 10000) {
      await execFileAsync('ffmpeg', ['-y', '-i', bodyPath, '-i', card,
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v];[0:a][1:a]concat=n=2:v=0:a=1[a]',
        '-map', '[v]', '-map', '[a]', '-threads', '1', '-filter_threads', '1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-b:a', '128k', merged],
        { maxBuffer: 1024 * 1024 * 10, timeout: 8 * 60 * 1000 });
    }
    return { path: merged, applied: true, seconds: clean.seconds, fonts };
  } catch (e) {
    const msg = String(e.message || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300);
    console.error('brand card failed, shipping the film as cut:', msg);
    return { path: bodyPath, applied: false, error: msg, fonts };
  } finally {
    for (const f of [frame, card]) { try { fs.unlinkSync(f); } catch (e) {} }
  }
}

async function assembleMovie(movie, dir, opts) {
  const W = opts.W, H = opts.H;
  const included = [];
  for (let i = 0; i < movie.scenes.length; i++) if (fs.existsSync(movieSceneFiles(dir, i).clip)) included.push(i);
  if (!included.length) throw new Error('no scene clips on disk to assemble (assets were not generated for this movie)');
  for (const sc of movie.scenes) sc.assembled = false;
  const overlap = (opts.crossfade && included.length + (opts.titleCard ? 1 : 0) > 1) ? 0.5 : 0;
  const { cues, starts } = await computeSceneDurations(movie, dir, included, overlap, opts.titleCard);
  fs.writeFileSync(path.join(dir, 'subtitles.vtt'), buildVtt(cues));

  const totalSegs = included.length + (opts.titleCard ? 1 : 0);
  const segFiles = [];

  // optional opening title card
  if (opts.titleCard) {
    const tPath = path.join(dir, 'title.mp4');
    const size = Math.max(36, Math.round(W / 14));
    const vf = "drawtext=fontfile=" + FONT + ":text='" + escDrawtext(movie.title) + "':fontcolor=#F3ECDA:fontsize=" + size +
      ":x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=#0E2A2B@0.75:boxborderw=40" +
      ',fade=t=in:st=0:d=0.5,fade=t=out:st=2.0:d=0.5,format=yuv420p';
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-t', '2.5', '-i', 'color=c=0x0E2A2B:s=' + W + 'x' + H + ':r=30',
      '-f', 'lavfi', '-t', '2.5', '-i', 'anullsrc=r=44100:cl=mono',
      '-vf', vf, '-r', '30', '-threads', '1', '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-pix_fmt', 'yuv420p', tPath],
      { maxBuffer: 1024 * 1024 * 10, timeout: 5 * 60 * 1000 });
    segFiles.push(tPath);
    if (opts.onProgress) opts.onProgress(segFiles.length / totalSegs);
  }

  for (const i of included) {
    const sc = movie.scenes[i];
    const f = movieSceneFiles(dir, i);
    // A truncated track counts as no track: the scene plays silenced rather than
    // taking the whole film down at the mux step.
    const hasNarr = fs.existsSync(f.narr) && fs.statSync(f.narr).size > 2048 &&
      (await mediaDuration(f.narr).catch(() => 0)) > 0.2;
    const clipDur = await mediaDuration(f.clip);
    const padDur = Math.max(0, sc.duration - clipDur);
    const args = ['-y', '-i', f.clip];
    if (hasNarr) args.push('-i', f.narr); else args.push('-f', 'lavfi', '-t', sc.duration.toFixed(3), '-i', 'anullsrc=r=44100:cl=mono');
    let vchain = 'tpad=stop_mode=clone:stop_duration=' + padDur.toFixed(3) +
      ',scale=' + W + ':' + H + ':force_original_aspect_ratio=increase,crop=' + W + ':' + H;
    if (opts.burnSubtitles && sc.narration) vchain += ',' + burnedCaptionFilters(sc.narration, W).join(',');
    vchain += ',format=yuv420p';
    const fc = '[0:v]' + vchain + '[v]' + (hasNarr ? ';[1:a]apad[a]' : '');
    args.push('-filter_complex', fc, '-map', '[v]', '-map', hasNarr ? '[a]' : '1:a',
      '-t', sc.duration.toFixed(3), '-r', '30', '-threads', '1', '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', path.join(dir, 'seg' + i + '.mp4'));
    await execFileAsync('ffmpeg', args, { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
    segFiles.push(path.join(dir, 'seg' + i + '.mp4'));
    if (opts.onProgress) opts.onProgress(segFiles.length / totalSegs);
  }

  let concatPath = path.join(dir, 'concat.mp4');
  if (overlap) {
    // 0.5s crossfades between segments (video xfade + audio acrossfade).
    // Folded pairwise: one xfade at a time, so only two streams are ever decoded.
    // The single graph that took every segment at once needed all of them decoded
    // simultaneously, which restarted the whole free Render instance mid-assembly
    // on a five scene film and left it looping resume -> OOM -> resume.
    const segDurs = (opts.titleCard ? [2.5] : []).concat(included.map(i => movie.scenes[i].duration || 5));
    const enc = ['-r', '30', '-threads', '1', '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100'];
    const streamConcat = async () => {
      const listPath = path.join(dir, 'list.txt');
      fs.writeFileSync(listPath, segFiles.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'));
      await execFileAsync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', concatPath], { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
    };
    let cur = segFiles[0];
    let curDur = segDurs[0];
    let prevTmp = null;
    try {
    for (let k = 1; k < segFiles.length; k++) {
      const outPath = path.join(dir, 'xf' + k + '.mp4');
      const off = Math.max(0, curDur - overlap);
      const fc = '[0:v][1:v]xfade=transition=fade:duration=' + overlap + ':offset=' + off.toFixed(3) + '[v];' +
        '[0:a][1:a]acrossfade=d=' + overlap + '[a]';
      await execFileAsync('ffmpeg', ['-y', '-i', cur, '-i', segFiles[k], '-filter_complex', fc,
        '-map', '[v]', '-map', '[a]'].concat(enc, [outPath]),
        { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
      curDur = curDur + segDurs[k] - overlap;
      if (prevTmp) { try { fs.unlinkSync(prevTmp); } catch (e) {} }
      prevTmp = outPath;
      cur = outPath;
      if (opts.onProgress) opts.onProgress(0.75 + 0.2 * (k / Math.max(1, segFiles.length - 1)));
    }
    fs.copyFileSync(cur, concatPath);
    try { fs.unlinkSync(cur); } catch (e) {}
    } catch (e) {
      // a dissolve needs a re-encode; if that cannot run here, deliver hard cuts
      // rather than no film at all
      console.error('movie ' + movie.id + ' crossfade assembly failed, falling back to hard cuts:', e.message);
      for (const i of included) movie.scenes[i].crossfadeError = e.message;
      await streamConcat();
    }
  } else {
    const listPath = path.join(dir, 'list.txt');
    fs.writeFileSync(listPath, segFiles.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'));
    await execFileAsync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', concatPath], { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
  }

  // optional music bed: looped under the movie, automatically ducked by narration
  let bodyPath = concatPath;
  if (opts.musicFile && fs.existsSync(opts.musicFile)) {
    const mixedPath = path.join(dir, 'mixed.mp4');
    const vol = Math.min(Math.max(parseFloat(opts.musicVolume) || 0.3, 0.05), 1);
    const fc = '[1:a]volume=' + vol.toFixed(2) + '[m];[m][0:a]sidechaincompress=threshold=0.02:ratio=6:attack=200:release=1000[duck];' +
      '[duck][0:a]amix=inputs=2:duration=first:dropout_transition=2,volume=2.0,alimiter=limit=0.95[a]';
    await execFileAsync('ffmpeg', ['-y', '-i', concatPath, '-stream_loop', '-1', '-i', opts.musicFile,
      '-filter_complex', fc, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-shortest', mixedPath],
      { maxBuffer: 1024 * 1024 * 10, timeout: 10 * 60 * 1000 });
    bodyPath = mixedPath;
  }

  // `brand` never survived a restart (it is not a movies column), and films render
  // across restarts, so the card silently vanished. Resolve from the saved kit when
  // this run did not carry one, unless the film was explicitly born unbranded.
  let cardBrand = opts.brand || movie.brand || null;
  if (!cardBrand && !(movie.render && movie.render.brandOptOut) && movie.key) {
    try { cardBrand = await brandGet(movie.key); } catch (e) { cardBrand = null; }
  }
  if (cardBrand) {
    const before = bodyPath;
    const card = await appendBrandCard(dir, cardBrand, W, H, before);
    if (card.applied) {
      bodyPath = card.path;
      if (bodyPath !== before) { try { fs.unlinkSync(before); } catch (e) {} }
    }
    movie.brandCard = { applied: !!card.applied, seconds: card.seconds || null, error: card.error || null };
  } else {
    movie.brandCard = { applied: false, error: 'no brand kit on this film' };
  }

  const finalPath = path.join(dir, 'final.mp4');
  try {
    await execFileAsync('ffmpeg', ['-y', '-i', bodyPath, '-i', path.join(dir, 'subtitles.vtt'),
      '-map', '0', '-map', '1', '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
      '-metadata:s:s:0', 'language=' + movieLangCode(movie.language),
      // without this the index sits at the end of the file and a phone has to pull
      // all 8MB before the first frame, which is the spinner that never resolves
      '-movflags', '+faststart', finalPath],
      { maxBuffer: 1024 * 1024 * 10, timeout: 5 * 60 * 1000 });
  } catch (e) {
    console.error('movie subtitle mux failed, shipping without embedded subs:', e.message);
    try {
      await execFileAsync('ffmpeg', ['-y', '-i', bodyPath, '-c', 'copy', '-movflags', '+faststart', finalPath],
        { maxBuffer: 1024 * 1024 * 10, timeout: 5 * 60 * 1000 });
    } catch (e2) { fs.copyFileSync(bodyPath, finalPath); }
    movie.subtitleNote = 'subtitles available at /v1/movie/' + movie.id + '/subtitles (embedding failed: ' + e.message + ')';
  }
  for (const f of segFiles) { try { fs.unlinkSync(f); } catch (e) {} }
  if (opts.titleCard) { try { fs.unlinkSync(path.join(dir, 'title.mp4')); } catch (e) {} }
  for (const f of [path.join(dir, 'list.txt'), concatPath, path.join(dir, 'mixed.mp4')]) { try { fs.unlinkSync(f); } catch (e) {} }
  return Math.round((await mediaDuration(finalPath)) * 100) / 100;
}

// light metering for the companion endpoints (script preview, assembly retry)
async function chargeUse(key, n) {
  const { used } = await getUsage(key);
  if (!isOwnerKey(key) && used + n > FREE_MONTHLY_LIMIT) return false;
  await addUsage(key, n);
  return true;
}

// ---------- the pipeline ----------
async function runMoviePipeline(movie, opts) {
  const dir = path.join(MOVIE_DIR, movie.id);
  fs.mkdirSync(dir, { recursive: true });
  const W = opts.W, H = opts.H;
  const continuity = normalizeContinuity(opts.continuity === undefined ? movie.continuity : opts.continuity);
  movie.continuity = continuity;
  try {
    movie.status = 'scripting';
    movie.step = 'script';
    movie.progress = 3;
    await mvSave(movie);

    // 1. script
    let rawScenes;
    if (opts.providedScenes) rawScenes = opts.providedScenes;
    else rawScenes = await retryOnce(() => groqMovieScenes(opts.story, opts.style, opts.language, MOVIE_MAX_SCENES), 3000);
    const scenes = normalizeScriptScenes(rawScenes);
    if (!scenes.length) throw new Error('script produced no usable scenes');
    // character consistency: one fixed character/setting block (age, build,
    // clothing colors, distinctive feature) prepended to EVERY scene prompt, and
    // a seed derived from that block so all scenes share the same visual identity.
    // On resume the block is already baked into the stored prompts.
    if (!opts.resume) {
      const inherited = castFromBible(opts.bible || (movie.render && movie.render.bible) || '');
      const cast = inherited.length ? inherited : await groqCast(opts.story, movie.title);
      if (cast.length) {
        movie.cast = cast;
        applyCast(scenes, cast).forEach((sc, i) => { scenes[i] = sc; });
        movie.characterBlock = cast.map((c) => c.description).join('; ').slice(0, 400);
        const seriesId = movie.render && movie.render.seriesId;
        if (seriesId && !inherited.length) await seriesAppendCast(movie.key, seriesId, castToBible(cast));
      } else {
        const characterBlock = await groqCharacterBlock(opts.story, movie.title);
        if (characterBlock) {
          movie.characterBlock = characterBlock;
          for (const sc of scenes) if (sc.visualPrompt) sc.visualPrompt = (characterBlock + ', ' + sc.visualPrompt).slice(0, 700);
        }
      }
    }
    const movieSeed = movieSeedFromText(movie.characterBlock || movie.title || movie.id);
    for (const sc of scenes) {
      if (sc.visualPrompt) {
        const g = contentGuard(sc.visualPrompt);
        sc.visualPrompt = g.prompt;
        sc.contentGuard = g.applied ? { applied: true, replaced: g.replaced } : undefined;
      }
    }
    // storyboard is visible right away; per-scene outputs are filled in as they finish
    movie.scenes = scenes.map((sc, idx) => {
      const prev = (opts.resume && opts.providedScenes && opts.providedScenes[idx]) || null;
      return {
        id: sc.id, visualPrompt: sc.visualPrompt || (prev && prev.visualPrompt) || null,
        narration: sc.narrationText || (prev && prev.narration) || null,
        contentGuard: sc.contentGuard || (prev && prev.contentGuard) || null,
        imageUrl: (prev && prev.imageUrl) || null, imageSourceUrl: (prev && prev.imageSourceUrl) || null,
        clipUrl: (prev && prev.clipUrl) || null, narrationUrl: (prev && prev.narrationUrl) || null,
        clipSource: (prev && prev.clipSource) || null, duration: (prev && prev.duration) || null,
        narrationError: (prev && prev.narrationError) || null
      };
    });
    movie.status = 'processing';
    movie.totalScenes = movie.scenes.length;
    const scenePlan = chainPlan(movie.scenes.length, continuity);
    const publishedSceneImages = new Map(); // scene index -> public URL
    let prevEndFrame = null; // public URL of the previous clip's final frame
    movie.currentScene = 0;
    movie.progress = 6;
    await mvSave(movie);

    // 2-4. per scene: image -> animate -> narration (sequential, retry each step once)
    const per = 74 / scenes.length; // progress 6 -> 80
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      const out = movie.scenes[i]; // storyboard object created above, enriched per step
      const assetBase = movie.baseUrl + '/v1/movie/' + movie.id + '/scenes/' + i + '/';

      // image (idempotent: a file from a previous run is reused; 3 attempts, 5s apart)
      let imageUrl = sc.imageUrl;
      let cfPrompt = null;
      if (!imageUrl) {
        const fullPrompt = [sc.visualPrompt, opts.style, 'cinematic film still, consistent characters and setting across all scenes'].filter(Boolean).join(', ');
        if (cfReady) {
          cfPrompt = fullPrompt; // Cloudflare Workers AI: bytes written directly below
        } else {
          const params = new URLSearchParams({ width: String(W), height: String(H), nologo: 'true', seed: String(movieSeed) });
          imageUrl = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(fullPrompt) + '?' + params;
        }
      }
      const imgPath = path.join(dir, 'scene' + i + '.jpg');
      movie.step = 'images';
      await mvSave(movie);
      if (!fs.existsSync(imgPath) && !(await mvRestoreAsset(movie.id, 'scene' + i + '.jpg'))) {
        try {
          if (cfPrompt) {
            try {
              await retryAsync(async () => {
                const { buf } = await cfGenerateImage(cfPrompt, movieSeed);
                fs.writeFileSync(imgPath, buf);
              }, 2, 4000);
              out.imageSourceUrl = assetBase + 'image';
            } catch (cfErr) {
              // Cloudflare's free daily allocation runs out. A film that was paid
              // for should not die for that, so draw the still on Replicate, and
              // only then fall back to the keyless provider (metered per IP).
              const cfNote = String(cfErr.message || cfErr).slice(0, 90);
              try {
                await retryAsync(async () => {
                  const { buf } = await replicateGenerateImage(cfPrompt, W, H, movieSeed);
                  fs.writeFileSync(imgPath, buf);
                }, 2, 4000);
                out.imageSourceUrl = assetBase + 'image';
                out.imageProvider = 'replicate';
                out.imageNote = 'cloudflare was unavailable: ' + cfNote;
              } catch (repErr) {
                const params = new URLSearchParams({ width: String(W), height: String(H), nologo: 'true', seed: String(movieSeed) });
                const fallbackUrl = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(cfPrompt) + '?' + params;
                // that provider meters at one image per 45 seconds per IP
                await retryAsync(() => mvFetchImage(fallbackUrl, imgPath), 3, 50000);
                out.imageSourceUrl = fallbackUrl;
                out.imageProvider = 'pollinations';
                out.imageNote = 'cloudflare and replicate were unavailable: ' + cfNote + ' / ' + String(repErr.message || repErr).slice(0, 80);
              }
              console.error('movie scene ' + i + ' still used a fallback provider:', out.imageProvider, out.imageNote);
            }
          } else {
            await retryAsync(() => mvFetchImage(imageUrl, imgPath), 3, 5000);
            out.imageSourceUrl = imageUrl;
          }
        } catch (e) {
          // one bad still should cost one scene, not the whole film
          out.imageError = e.message;
          console.error('movie scene ' + i + ' image failed, dropping the scene:', e.message);
          movie.currentScene = i + 1;
          movie.progress = Math.round(6 + per * (i + 1));
          await mvSave(movie);
          continue;
        }
      }
      await mvSaveAsset(movie.id, 'scene' + i + '.jpg');
      out.imageUrl = assetBase + 'image';
      movie.progress = Math.round(6 + per * (i + 0.4));
      await mvSave(movie);

      // animate (real motion; Ken Burns fallback so the movie still completes; idempotent)
      const clipPath = path.join(dir, 'clip' + i + '.mp4');
      const animPrompt = [sc.visualPrompt, opts.style].filter(Boolean).join(', ') || 'slow cinematic camera drift, subtle motion';
      if (!fs.existsSync(clipPath)) await mvRestoreAsset(movie.id, 'clip' + i + '.mp4');
      // which still opens this shot: the previous clip's last frame when the
      // film is chained, otherwise this scene's own image
      let startImageUrl = null;
      out.startsFrom = scenePlan[i] ? scenePlan[i].startsFrom : 'scene_image';
      if (out.startsFrom === 'previous_clip' && prevEndFrame) startImageUrl = prevEndFrame;
      if (!startImageUrl) {
        if (!publishedSceneImages.has(i)) {
          try {
            publishedSceneImages.set(i, await publishImageForProvider(fs.readFileSync(imgPath), movie.baseUrl, sc.visualPrompt));
          } catch (e) {
            publishedSceneImages.set(i, null);
            console.error('movie scene ' + i + ' could not publish its still:', e.message);
          }
        }
        startImageUrl = publishedSceneImages.get(i) || out.imageSourceUrl || imageUrl;
        out.startsFrom = 'scene_image';
      }
      const tier = (movie.render && movie.render.quality) || 'standard';
      if (!fs.existsSync(clipPath)) {
        movie.step = 'animate';
        await mvSave(movie);
        if (movieI2VProviders().length && tier !== 'storyboard') {
          try {
            const shotSeconds = tier === 'high' ? 10 : 5;
            const r = await retryOnce(() => movieI2VClip(startImageUrl, animPrompt, shotSeconds), 3000);
            await downloadVideoToDisk(r.videoUrl, clipPath);
            out.clipSource = r.model;
            out.clipError = null;
          } catch (e) {
            out.clipError = e.message; // surfaced in the scene, not just the log
            console.error('movie scene ' + i + ' i2v failed, using Ken Burns fallback:', e.message);
          }
        }
        if (!out.clipSource) {
          await retryOnce(() => movieKenBurns(imgPath, clipPath, 5, W, H, i), 2000);
          out.clipSource = 'ken_burns';
          if (tier === 'storyboard') out.note = 'storyboard pass: stills only, no video model was called';
        }
        await mvSaveAsset(movie.id, 'clip' + i + '.mp4');
      } else if (!out.clipSource) {
        out.clipSource = 'restored'; // came from the DB mirror
      }

      // hand this shot's final frame to the next scene
      prevEndFrame = null;
      if (continuity === 'chained' && i < movie.scenes.length - 1) {
        try {
          prevEndFrame = await publishImageForProvider(await lastFrameOfClip(clipPath, W, H), movie.baseUrl, 'continuity frame');
        } catch (e) {
          console.error('movie scene ' + i + ' continuity frame failed:', e.message);
        }
      }
      out.clipUrl = assetBase + 'clip';
      movie.progress = Math.round(6 + per * (i + 0.8));
      await mvSave(movie);

      // narration (silent-scene fallback; idempotent)
      if (sc.narrationText) {
        const narrPath = path.join(dir, 'narr' + i + '.mp3');
        movie.step = 'narration';
        await mvSave(movie);
        if (!fs.existsSync(narrPath)) await mvRestoreAsset(movie.id, 'narr' + i + '.mp3');
        if (!fs.existsSync(narrPath)) {
          try {
            const cast = spokenLine(sc.narrationText, movie.narratorVoice, movie.language, castForMovie(movie));
            await retryOnce(() => speakText(cast.text, cast.voice, opts.rate, narrPath), 2000);
            await mvSaveAsset(movie.id, 'narr' + i + '.mp3');
          } catch (e) {
            out.narrationError = 'narration failed: ' + e.message; // scene continues silently
          }
        }
        if (fs.existsSync(narrPath)) {
          out.narrationUrl = assetBase + 'narration';
          try { out.narrationDuration = await mediaDuration(narrPath); } catch (e) {}
        }
      }
      movie.currentScene = i + 1;
      movie.progress = Math.round(6 + per * (i + 1));
      await mvSave(movie);
    }

    if (isAllFallback(movie.scenes)) {
      movie.motionNote = 'no scene got provider motion (image-to-video unconfigured or failing); Ken Burns pans were used instead';
    }
    await mvSave(movie);

    // 5+6. subtitles + assembly (shared with POST /v1/movie/:id/assemble)
    movie.status = 'assembling';
    movie.step = 'subtitles';
    movie.progress = 82;
    await mvSave(movie);
    let musicFile = null;
    if (opts.musicUrl) {
      musicFile = path.join(dir, 'music.mp3');
      try {
        await retryOnce(() => downloadVideoToDisk(opts.musicUrl, musicFile), 2000);
      } catch (e) {
        musicFile = null; // music is optional: finish the movie without it
        movie.musicNote = 'music download failed, rendered without music: ' + e.message;
      }
    } else if (fs.existsSync(path.join(dir, 'music.mp3'))) {
      musicFile = path.join(dir, 'music.mp3'); // resumed run: keep the bed already on disk
    } else if (opts.musicMood && opts.musicMood !== 'none') {
      try { musicFile = await ensureMusicTracks(opts.musicMood); }
      catch (e) { movie.musicNote = 'music bed unavailable: ' + e.message; }
    }
    movie.step = 'assembly';
    await mvSave(movie);
    movie.duration = await assembleMovie(movie, dir, {
      W, H, musicFile, musicVolume: opts.musicVolume,
      burnSubtitles: opts.burnSubtitles, titleCard: opts.titleCard, crossfade: opts.crossfade,
      brand: movie.brand || opts.brand || null,
      onProgress: (f) => { movie.progress = Math.round(82 + 13 * f); }
    });
    if (movie.brandCard) movie.render = { ...(movie.render || {}), brandCard: movie.brandCard };
    await mvSaveAsset(movie.id, 'final.mp4');
    try { await publishToR2(movie); } catch (e) { console.error('R2 publish failed:', e.message); }
    await mvSaveAsset(movie.id, 'subtitles.vtt');
    movie.status = 'done';
    movie.progress = 100;
    movie.error = null;
    movie.assemblyStale = false; // the cut matches the shots
    await mvSave(movie);
    fireMovieWebhook(movie);
  } catch (e) {
    // assembly/pipeline failure: per-scene assets are preserved and still fetchable
    movie.status = movie.scenes && movie.scenes.length && movie.scenes.some(s => s.clipUrl) ? 'partial' : 'failed';
    movie.error = e.message;
    await mvSave(movie);
    fireMovieWebhook(movie);
  }
}

function fireMovieWebhook(movie) {
  if (!movie.webhook) return;
  fetch(movie.webhook, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: movie.status === 'done' ? 'movie.completed' : 'movie.failed',
      movie_id: movie.id, status: movie.status, error: movie.error || null,
      videoUrl: movie.status === 'done' ? '/v1/movie/' + movie.id + '/file' : null,
      duration: movie.duration || null, scenes: movie.scenes || []
    })
  }).catch(e => console.error('movie webhook failed:', e.message));
}

// ---------- endpoints ----------
// POST /v1/movie/draft { prompt, style?, language?, aspectRatio?, scenes?, duration?, character? } -> 1 use
// Renders nothing and touches no provider: this is the approval gate.
// POST /v1/film { prompt, quality? } -> one call, one film.
// The two-step flow (draft, read it, approve) is right when you are deciding what
// to make. When you already know, it is three screens for one idea: this drafts the
// shot list, registers it, and starts the render in the same request.
app.post('/v1/film', async (req, res) => {
  const b = req.body || {};
  const prompt = String(b.prompt || b.story || b.idea || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt is required' });
  if (prompt.length > 2000) return res.status(400).json({ error: 'prompt is too long (max 2000 characters)' });
  const language = String(b.language || 'English').trim().slice(0, 40);
  const ar = String(b.aspectRatio || b.aspect || '9:16').toLowerCase();
  const aspect = (ar === '16:9' || ar === 'wide' || ar === 'landscape') ? '16:9' : '9:16';
  const wanted = parseInt(b.scenes, 10);
  const scenesWanted = isFinite(wanted) ? Math.min(Math.max(2, wanted), MOVIE_MAX_SCENES) : 4;
  const quality = ['storyboard', 'standard', 'high'].includes(String(b.quality || '')) ? String(b.quality) : 'storyboard';
  const style = String(b.style || '').trim().slice(0, 300);

  let scenes = [];
  try {
    scenes = normalizeScriptScenes(await retryOnce(() => groqMovieScenes(prompt, style, language, scenesWanted), 3000));
  } catch (e) {
    return res.status(502).json({ error: 'script failed: ' + e.message });
  }
  if (!scenes.length) return res.status(502).json({ error: 'script produced no usable scenes' });

  const draftId = 'drf_' + crypto.randomUUID();
  const draft = {
    title: String(b.title || prompt).trim().slice(0, 80) || 'Untitled film',
    logline: String(b.logline || '').trim().slice(0, 200),
    styleBible: style,
    character: String(b.character || '').trim().slice(0, 300) || null,
    musicMood: MOVIE_MOODS.includes(String(b.musicMood || '').toLowerCase()) ? String(b.musicMood).toLowerCase() : 'calm',
    scenes,
    suggested: { aspectRatio: aspect, language, quality, narratorVoice: movieDefaultVoice(language) }
  };
  await mvDraftSave({ id: draftId, key: req.apiKey, prompt, language, draft, createdAt: new Date().toISOString() });

  try {
    const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/v1/movie/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': req.headers['x-api-key'] || '' },
      body: JSON.stringify({ draft_id: draftId, quality, title: b.title, language, aspectRatio: aspect })
    });
    const data = await r.json().catch(() => ({}));
    return res.status(r.status).json(Object.assign({ quick: true, quality, shot_list: scenes.map(s => ({ visualPrompt: s.visualPrompt, narrationText: s.narrationText })) }, data));
  } catch (e) {
    return res.status(502).json({ error: 'could not start the render: ' + e.message, draft_id: draftId });
  }
});

app.post('/v1/movie/draft', async (req, res) => {
  const b = req.body || {};
  const prompt = String(b.prompt || b.idea || b.story || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt is required' });
  if (prompt.length > 2000) return res.status(400).json({ error: 'prompt is too long (max 2000 characters)' });
  if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'drafting needs GROQ_API_KEY or GEMINI_API_KEY on the server' });

  const ar = String(b.aspectRatio || b.aspect || '9:16').toLowerCase();
  const aspect = (ar === '16:9' || ar === 'wide' || ar === 'landscape' || ar === 'widescreen') ? '16:9' : '9:16';
  const language = String(b.language || 'English').trim().slice(0, 40);
  const seriesDraft = b.seriesId ? await seriesOwn(String(b.seriesId), req.apiKey) : null;
  const styleInput = String(b.style || '').trim().slice(0, 300);
  const style = seriesDraft && seriesDraft.bible
    ? (seriesDraft.bible + '. ' + styleInput).trim().slice(0, 900)
    : styleInput;
  const character = String(b.character || '').trim().slice(0, 300);
  const duration = clampDuration(b.duration, 5);
  const wanted = parseInt(b.scenes, 10);
  const scenesWanted = isFinite(wanted) ? Math.min(Math.max(4, wanted), MOVIE_MAX_SCENES) : Math.min(MOVIE_MAX_SCENES, 5);

  const daily = await mvDraftDailyUsed(req.apiKey);
  if (daily.count >= MOVIE_DRAFT_DAILY_LIMIT && !isOwnerKey(req.apiKey)) {
    return res.status(429).json({ error: 'Rate limit: ' + MOVIE_DRAFT_DAILY_LIMIT + ' shot lists per key per day. Try again tomorrow.', used_today: daily.count, limit: MOVIE_DRAFT_DAILY_LIMIT });
  }
  if (!(await chargeUse(req.apiKey, MOVIE_DRAFT_COST))) {
    const { used } = await getUsage(req.apiKey);
    return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
  }

  // A shot list you wrote yourself needs no model at all: hand it in as `scenes`
  // and it is registered as an approved draft, so a spent LLM quota can never
  // stop a film you already know how to make. Nothing is charged for it.
  const handWritten = Array.isArray(b.scenes) && b.scenes.length ? normalizeScriptScenes(b.scenes) : null;
  if (handWritten && handWritten.length) {
    await addUsage(req.apiKey, -MOVIE_DRAFT_COST);
    const handId = 'drf_' + crypto.randomUUID();
    const handDraft = {
      title: String(b.title || prompt).trim().slice(0, 80) || 'Untitled film',
      logline: String(b.logline || '').trim().slice(0, 200),
      styleBible: String(b.style || '').trim().slice(0, 400),
      character: character || null,
      musicMood: MOVIE_MOODS.includes(String(b.musicMood || '').toLowerCase()) ? String(b.musicMood).toLowerCase() : 'calm',
      scenes: handWritten
    };
    for (const sc of handDraft.scenes) {
      if (!sc.visualPrompt) continue;
      const g = contentGuard(sc.visualPrompt);
      sc.visualPrompt = g.prompt;
      sc.contentGuard = g.applied ? { applied: true, replaced: g.replaced } : null;
    }
    const handSuggested = {
      aspectRatio: aspect,
      narratorVoice: movieDefaultVoice(language),
      musicMood: handDraft.musicMood,
      titleCard: true,
      burnSubtitles: true,
      crossfade: true,
      continuity: 'chained',
      narrationRate: '+0%'
    };
    if (seriesDraft) handDraft.seriesId = seriesDraft.id;
    await mvDraftSave({ id: handId, key: req.apiKey, prompt, language, draft: Object.assign({}, handDraft, { suggested: handSuggested }), createdAt: new Date().toISOString() });
    return res.json({
      draft_id: handId,
      expires_at: new Date(Date.now() + MOVIE_DRAFT_TTL_HOURS * 3600e3).toISOString(),
      title: handDraft.title,
      logline: handDraft.logline,
      style_bible: handDraft.styleBible,
      character: handDraft.character,
      scenes: handDraft.scenes,
      suggested: handSuggested,
      notes: 'shot list supplied by the caller, no model used',
      language,
      duration_per_scene: duration,
      series_id: seriesDraft ? seriesDraft.id : null,
      cost: '0 uses (shot list supplied)'
    });
  }

  let draft;
  try {
    draft = await groqMovieDraft(prompt, { style, language, duration, character, scenes: scenesWanted });
  } catch (e) {
    // a failed draft is not a delivered draft: give the use back so a provider
    // outage cannot eat the monthly allowance
    await addUsage(req.apiKey, -MOVIE_DRAFT_COST);
    return res.status(502).json({ error: 'shot list generation failed: ' + e.message, charged: false, refunded: true });
  }
  // same respectful-content guard the render path applies, shown to the caller now
  for (const sc of draft.scenes) {
    if (!sc.visualPrompt) continue;
    const g = contentGuard(sc.visualPrompt);
    sc.visualPrompt = g.prompt;
    sc.contentGuard = g.applied ? { applied: true, replaced: g.replaced } : null;
  }

  const id = 'drf_' + crypto.randomUUID();
  const suggested = {
    aspectRatio: aspect,
    narratorVoice: movieDefaultVoice(language),
    musicMood: MOVIE_MOODS.includes(String(draft.musicMood || '').toLowerCase()) ? draft.musicMood : 'calm',
    titleCard: true,
    burnSubtitles: true,
    crossfade: true,
    continuity: 'chained',
    narrationRate: '+0%'
  };
  if (seriesDraft) draft.seriesId = seriesDraft.id;
  await mvDraftSave({ id, key: req.apiKey, prompt, language, draft: Object.assign({}, draft, { suggested }), createdAt: new Date().toISOString() });

  res.json({
    draft_id: id,
    expires_at: new Date(Date.now() + MOVIE_DRAFT_TTL_HOURS * 3600e3).toISOString(),
    title: draft.title,
    logline: draft.logline,
    style_bible: draft.styleBible,
    character: draft.character,
    scenes: draft.scenes,
    suggested,
    notes: draft.notes,
    language,
    duration_per_scene: duration,
    series_id: seriesDraft ? seriesDraft.id : null,
    cost: MOVIE_DRAFT_COST + ' use',
    next: 'review and edit the shots, then POST /v1/movie/create with { draft_id, scenes }'
  });
});

app.post('/v1/movie/create', async (req, res) => {
  const b = req.body || {};
  // director mode: render an approved shot list (draft_id) instead of a blind story
  const draftId = String(b.draft_id || b.draftId || '').trim();
  const draftRecord = draftId ? await mvDraftGet(draftId, req.apiKey) : null;
  if (draftId && !draftRecord) return res.status(404).json({ error: 'draft not found (it may have expired - draft a new shot list)' });
  const draft = (draftRecord && draftRecord.draft) || null;
  const sg = (draft && draft.suggested) || {};
  const draftScenes = draft && Array.isArray(draft.scenes) && draft.scenes.length ? draft.scenes : null;

  const title = String(b.title || (draft && draft.title) || '').trim().slice(0, 160);
  const story = String(b.story || (draftRecord && draftRecord.prompt) || '').trim().slice(0, 4000);
  const providedScenes = Array.isArray(b.scenes) && b.scenes.length ? b.scenes : draftScenes;
  if (!title) return res.status(400).json({ error: 'title is required' });
  if (!story && !providedScenes) return res.status(400).json({ error: 'story or scenes is required' });
  if (providedScenes && providedScenes.length > MOVIE_MAX_SCENES) return res.status(400).json({ error: 'too many scenes (max ' + MOVIE_MAX_SCENES + ')' });
  // a locked look renders no stills: every scene must bring its own image
  const lockedLook = b.lockedLook === true || b.lockedLook === 'true';
  if (lockedLook) {
    const missing = (providedScenes || []).filter(s => !(s && /^https:\/\//.test(String(s.image || s.imageUrl || '')))).length;
    if (!missing) { /* every scene has an image */ }
    else return res.status(400).json({ error: 'lockedLook needs an "image" URL on every scene (' + missing + ' missing)' });
  }

  const language = String(b.language || (draftRecord && draftRecord.language) || 'English').trim().slice(0, 40);
  const style = String(b.style || (draft && draft.styleBible) || '').trim().slice(0, 300);
  const rate = /^-?\d+%$/.test(String(b.narrationRate || sg.narrationRate || '')) ? String(b.narrationRate || sg.narrationRate) : '+0%';
  const ar = String(b.aspectRatio || b.aspect || sg.aspectRatio || '9:16').toLowerCase();
  const aspect = (ar === '16:9' || ar === 'wide' || ar === 'landscape' || ar === 'widescreen') ? '16:9' : '9:16';
  const W = aspect === '16:9' ? 1280 : 1080;
  const H = aspect === '16:9' ? 720 : 1920;
  const narratorVoice = VOICE_RE.test(String(b.narratorVoice || '')) ? String(b.narratorVoice)
    : (VOICE_RE.test(String(sg.narratorVoice || '')) ? String(sg.narratorVoice) : movieDefaultVoice(language));
  const hook = /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(b.webhook || '')) ? String(b.webhook) : null;
  const musicUrl = /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1))/.test(String(b.musicUrl || '')) ? String(b.musicUrl) : null;
  const musicVolume = Math.min(Math.max(parseFloat(b.musicVolume) || 0.3, 0.05), 1);
  const burnSubtitles = b.burnSubtitles === undefined && b.burnSubs === undefined ? !!sg.burnSubtitles : !!(b.burnSubtitles || b.burnSubs);
  const titleCard = b.titleCard === undefined ? !!sg.titleCard : !!b.titleCard;
  const moodWanted = String(b.musicMood || sg.musicMood || '').trim().toLowerCase();
  const musicMood = MOVIE_MOODS.concat('none').includes(moodWanted) ? moodWanted : null;
  const crossfade = b.crossfade === undefined ? (sg.crossfade === undefined ? true : !!sg.crossfade) : !!b.crossfade; // 0.5s crossfades between scenes
  const continuity = normalizeContinuity(b.continuity === undefined ? (sg.continuity || 'chained') : b.continuity); // chained shots by default
  // quality tiers: storyboard costs a fraction because it never calls a video model
  const qualityWanted = String(b.quality || sg.quality || 'standard').trim().toLowerCase();
  const quality = ['storyboard', 'standard', 'high'].includes(qualityWanted) ? qualityWanted : 'standard';
  const movieCost = quality === 'storyboard' ? MOVIE_STORYBOARD_COST : (quality === 'high' ? MOVIE_HIGH_COST : MOVIE_USAGE_COST);
  const seriesRecord = b.seriesId ? await seriesOwn(String(b.seriesId), req.apiKey) : null;
  const look = seriesRecord && seriesRecord.bible ? (seriesRecord.bible + '. ' + style).trim().slice(0, 900) : style;

  // daily rate limit: 3 movie creates per key per day
  const daily = await movieDailyUsed(req.apiKey);
  if (daily.count >= MOVIE_DAILY_LIMIT && !isOwnerKey(req.apiKey)) {
    return res.status(429).json({ error: 'Rate limit: ' + MOVIE_DAILY_LIMIT + ' movie creations per key per day. Try again tomorrow.', used_today: daily.count, limit: MOVIE_DAILY_LIMIT });
  }

  // heavy pipeline: the whole call counts as 20 uses against the monthly limit
  const { month, used } = await getUsage(req.apiKey);
  if (used + movieCost > FREE_MONTHLY_LIMIT) {
    return res.status(429).json({ error: 'Free monthly limit too low for a movie render (needs ' + movieCost + ' uses). Email support to upgrade.', month, limit: FREE_MONTHLY_LIMIT, used, needed: movieCost });
  }
  await addUsage(req.apiKey, movieCost);
  res.setHeader('X-Usage-Limit', FREE_MONTHLY_LIMIT);
  res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - movieCost));

  const id = 'mov_' + crypto.randomUUID();
  // the approved shots are saved up front: if the instance dies before the first
  // still renders, boot resume still knows what film was ordered
  const plannedScenes = (providedScenes || []).map((sc, i) => ({
    id: 's' + (i + 1),
    shot: sc.shot || null,
    visualPrompt: sc.visualPrompt || sc.visual || sc.prompt || null,
    narrationText: sc.narrationText || sc.narration || null,
    duration: Math.min(10, Math.max(3, Math.round(Number(sc.duration) || 5))),
    image: sc.image || sc.imageUrl || null,
  }));
  // brand: an explicit object wins, `brand: false` opts out, otherwise the saved kit
  const brandOptOut = b.brand === false || b.brandCard === false;
  const brand = brandOptOut
    ? null
    : (normalizeBrand(b.brand) || await brandGet(req.apiKey));
  const movie = {
    id, key: req.apiKey, title, status: 'queued', progress: 0, error: null,
    aspect, language, style, narratorVoice, duration: null, scenes: plannedScenes, continuity, brand,
    render: { musicUrl, musicVolume, burnSubtitles, titleCard, musicMood, crossfade, style: look, rate, quality, brandOptOut, seriesId: seriesRecord ? seriesRecord.id : null },
    createdAt: new Date().toISOString(),
    webhook: hook, baseUrl: 'https://' + req.get('host')
  };
  await mvSave(movie);
  movieDailyIncr(req.apiKey);
  if (draftRecord) await mvDraftDelete(draftRecord.id); // spent: the shots now live on the movie
  // sequential background worker: one movie renders at a time, the rest queue
  movieEnqueue('create:' + id, async () => {
    try { await runMoviePipeline(movie, { story, providedScenes, language, style, rate, W, H, musicUrl, musicVolume, burnSubtitles, titleCard, musicMood, crossfade, continuity }); }
    catch (e) { console.error('movie pipeline crashed:', e.message); }
  });
  res.status(202).json({
    movie_id: id, jobId: id, status: 'queued',
    poll: '/v1/movie/' + id, status_url: '/v1/movie/' + id,
    video_url: '/v1/movie/' + id + '/file', subtitles_url: '/v1/movie/' + id + '/subtitles',
    scene_count_planned: providedScenes ? providedScenes.length : null,
    continuity,
    draft_id: draftRecord ? draftRecord.id : null,
    brand_card: brand ? { name: brand.name, whatsapp: brand.phoneDisplay, seconds: brand.seconds } : null,
    locked_look: lockedLook,
    quality,
    cost: movieCost + ' uses', daily_limit: MOVIE_DAILY_LIMIT, webhook: !!hook
  });
});

// GET/POST /v1/brand -> the card stamped on every film
app.get('/v1/brand', async (req, res) => {
  const brand = await brandGet(req.apiKey);
  res.json({ brand: brand, note: brand ? null : 'no brand kit saved yet - POST /v1/brand to set one' });
});

app.post('/v1/brand', async (req, res) => {
  const brand = normalizeBrand(req.body || {});
  if (!brand) return res.status(400).json({ error: 'a business name is required (name, whatsapp, tagline, accent, seconds)' });
  await brandSave(req.apiKey, brand);
  res.json({ saved: true, brand, note: 'every new film now ends on this card unless the request sends brand: false' });
});

app.delete('/v1/brand', async (req, res) => {
  memoryBrands.delete(req.apiKey);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM brand_settings WHERE key = $1', [req.apiKey]); }
    catch (e) { console.error('brand delete failed:', e.message); }
  }
  res.json({ deleted: true });
});

// POST /v1/movie/:id/retry -> free
// A render can fail on something outside the film: a provider's daily cap, an
// out-of-memory restart mid-assembly. The film was paid for when it was created,
// so finishing it must not charge again. Only failed or partial films qualify,
// and it reuses every asset that already exists.
app.post('/v1/movie/:id/retry', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (!['failed', 'partial'].includes(m.status)) {
    return res.status(409).json({ error: 'only a failed or partial film can be retried (this one is ' + m.status + ')' });
  }
  if (!Array.isArray(m.scenes) || !m.scenes.length) return res.status(409).json({ error: 'this film has no shot list to retry' });
  m.status = 'queued';
  m.error = null;
  m.step = 'queued';
  m.progress = 0;
  m.assemblyStale = false;
  for (const sc of m.scenes) {
    if (sc.imageSourceUrl && !sc.imageError) continue;
    sc.imageError = null;
    sc.clipError = null;
  }
  await mvSave(m);
  const r = (m.render || {});
  movieEnqueue('retry:' + m.id, async () => {
    try {
      await runMoviePipeline(m, {
        story: m.story || m.logline || m.title,
        providedScenes: m.scenes.map((sc) => ({ visualPrompt: sc.visualPrompt, narrationText: sc.narration, duration: sc.duration || 5 })),
        language: m.language, style: r.style || m.style, rate: r.rate,
        W: m.aspect === '16:9' ? 1280 : 1080, H: m.aspect === '16:9' ? 720 : 1920,
        musicUrl: r.musicUrl, musicVolume: r.musicVolume, burnSubtitles: r.burnSubtitles, titleCard: r.titleCard,
        musicMood: r.musicMood, crossfade: r.crossfade, continuity: m.continuity || r.continuity, resume: true,
      });
    } catch (e) { console.error('movie retry crashed:', e.message); }
  });
  res.status(202).json({ movie_id: m.id, status: 'queued', cost: 'free', poll: '/v1/movie/' + m.id });
});

// spec-shaped job status: GET /v1/movie/status/:jobId
app.get('/v1/movie/status/:jobId', async (req, res) => {
  const m = await mvOwn(req.params.jobId, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const state = m.status === 'done' ? 'done'
    : ['partial', 'failed'].includes(m.status) ? 'failed'
    : m.status === 'queued' ? 'queued' : 'rendering';
  const done = state === 'done';
  res.json({
    jobId: m.id, state,
    progress: { currentScene: m.currentScene || null, totalScenes: m.totalScenes || (Array.isArray(m.scenes) ? m.scenes.length : null), step: m.step || null, percent: m.progress },
    videoUrl: done ? '/v1/movie/' + m.id + '/file' : null,
    continuity: m.continuity || 'independent',
    scenes: done ? (m.scenes || []).map(s => ({ imageUrl: s.imageUrl, clipUrl: s.clipUrl, narration: s.narration, clipSource: s.clipSource || null, startsFrom: s.startsFrom || null })) : null,
    error: m.error || null
  });
});

app.get('/v1/movie/list', async (req, res) => {
  if (pool && !dbBroken) {
    try {
      const r = await pool.query('SELECT id, title, status, aspect_ratio, duration, created_at FROM movies WHERE key = $1 ORDER BY created_at DESC LIMIT 50', [req.apiKey]);
      return res.json({ movies: r.rows.map(x => ({ id: x.id, title: x.title, status: x.status, aspectRatio: x.aspect_ratio, duration: x.duration, created_at: x.created_at })) });
    } catch (e) { console.error('movie list db failed:', e.message); }
  }
  const mine = [...memoryMovies.values()].filter(m => m.key === req.apiKey).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 50);
  res.json({ movies: mine.map(m => ({ id: m.id, title: m.title, status: m.status, aspectRatio: m.aspect, duration: m.duration, created_at: m.createdAt })) });
});

// POST /v1/movie/:id/publish -> free. Puts an existing cut into R2 and stores the key.
app.post('/v1/movie/:id/publish', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (!r2Ready()) return res.status(503).json({ error: 'R2 is not configured: set R2_BUCKET, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY' });
  try {
    const key = await publishToR2(m);
    if (!key) return res.status(404).json({ error: 'the cut is no longer on disk; create a new film' });
    return res.json({ movie_id: m.id, filmKey: key, url: r2Url(key, 3600) });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
});

// POST /v1/movie/:id/playable -> free. Re-encodes an old cut to H.264 High/yuv420p
// and re-indexes it. 4:4:4 films download fine and play nowhere on a phone.
app.post('/v1/movie/:id/playable', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const finalPath = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!finalPath) return res.status(404).json({ error: 'the cut is no longer on disk; create a new film' });
  const probe = await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,profile', '-of', 'json', finalPath], { maxBuffer: 1024 * 1024 });
  let info = {};
  try { info = (JSON.parse(probe.stdout).streams || [])[0] || {}; } catch (e) {}
  if (info.pix_fmt === 'yuv420p' && /Main|Baseline|High$/.test(String(info.profile || ''))) {
    return res.json({ movie_id: m.id, changed: false, pix_fmt: info.pix_fmt, profile: info.profile });
  }
  const tmp = finalPath.replace(/final\.mp4$/, 'final-playable.mp4');
  try {
    await execFileAsync('ffmpeg', ['-y', '-i', finalPath, '-threads', '1', '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-x264-params', 'rc-lookahead=0:ref=1',
      '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.0', '-c:a', 'copy',
      '-movflags', '+faststart', tmp], { maxBuffer: 1024 * 1024 * 10, timeout: 15 * 60 * 1000 });
    fs.renameSync(tmp, finalPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return res.status(502).json({ error: 'could not convert the cut: ' + e.message });
  }
  let published = null;
  try { published = await publishToR2(m); } catch (e) { console.error('R2 publish failed:', e.message); }
  return res.json({ movie_id: m.id, changed: true, from: info.pix_fmt || null, pix_fmt: 'yuv420p', published, bytes: fs.statSync(finalPath).size });
});

// POST /v1/movie/:id/remux -> free. Rewrites an existing cut with the index at the
// front. Films made before faststart existed cannot be re-assembled once the scene
// clips are gone, but their final.mp4 is still on disk and only needs re-indexing.
app.post('/v1/movie/:id/remux', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  // the cut is not always at MOVIE_DIR/<id>/final.mp4, so locate it the same way the
  // download route does instead of guessing the path
  const finalPath = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!finalPath) return res.status(404).json({ error: 'the cut is no longer on disk; create a new film' });
  const tmp = finalPath.replace(/final\.mp4$/, 'final-reindex.mp4');
  try {
    await execFileAsync('ffmpeg', ['-y', '-i', finalPath, '-c', 'copy', '-movflags', '+faststart', tmp],
      { maxBuffer: 1024 * 1024 * 10, timeout: 5 * 60 * 1000 });
    fs.renameSync(tmp, finalPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return res.status(502).json({ error: 'could not re-index the cut: ' + e.message });
  }
  return res.json({ movie_id: m.id, faststart: true, bytes: fs.statSync(finalPath).size });
});

app.get('/v1/movie/:id', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const done = m.status === 'done';
  const partial = m.status === 'partial';
  res.json({
    id: m.id, title: m.title, status: m.status, progress: m.progress !== undefined ? m.progress : (done ? 100 : null),
    error: m.error || null,
    videoUrl: (done || partial) && (m.status === 'done') ? '/v1/movie/' + m.id + '/file' : null,
    subtitlesUrl: '/v1/movie/' + m.id + '/subtitles',
    duration: m.duration || null,
    language: m.language, style: m.style, aspectRatio: m.aspect, narratorVoice: m.narratorVoice,
    continuity: m.continuity || 'independent',
    brandCard: m.brandCard || (m.render && m.render.brandCard) || null,
    cast: Array.isArray(m.cast) ? m.cast : [],
    scenes: (m.scenes || []).map(s => ({
      id: s.id, imageUrl: s.imageUrl, clipUrl: s.clipUrl, narration: s.narration,
      narrationUrl: s.narrationUrl, visualPrompt: s.visualPrompt, contentGuard: s.contentGuard || null,
      clipSource: s.clipSource, clipError: s.clipError || null, startsFrom: s.startsFrom || null, imageError: s.imageError || null,
      duration: s.duration, narrationError: s.narrationError || null,
      narrationDuration: s.narrationDuration || null, reShotAt: s.reShotAt || null
    })),
    motionNote: m.motionNote || null,
    subtitleNote: m.subtitleNote || null,
    musicNote: m.musicNote || null,
    assemblyStale: !!m.assemblyStale,
    step: m.step || null, currentScene: m.currentScene || null, totalScenes: m.totalScenes || (Array.isArray(m.scenes) ? m.scenes.length : null),
    created_at: m.createdAt,
    note: m.restored ? 'state restored from database (service restarted)' : undefined
  });
});

// ---------- DB-backed asset persistence (survives restarts even without a disk) ----------
// Every generated asset is mirrored into Postgres and restored to disk on
// demand. Makes movie files durable on any plan (free tier included).
const MOVIE_ASSET_MAX_BYTES = parseInt(process.env.MOVIE_ASSET_MAX_BYTES) || (64 * 1024 * 1024); // 64MB per asset
function mvAssetKind(file) {
  let m = /^scene(\d+)\.jpg$/.exec(file); if (m) return { kind: 'image', idx: parseInt(m[1]) };
  m = /^clip(\d+)\.mp4$/.exec(file); if (m) return { kind: 'clip', idx: parseInt(m[1]) };
  m = /^narr(\d+)\.mp3$/.exec(file); if (m) return { kind: 'narration', idx: parseInt(m[1]) };
  if (file === 'final.mp4') return { kind: 'final', idx: 0 };
  if (file === 'subtitles.vtt') return { kind: 'subtitles', idx: 0 };
  if (file === 'poster.jpg') return { kind: 'poster', idx: 0 };
  if (file === 'final-vertical.mp4') return { kind: 'final_vertical', idx: 0 };
  if (file === 'trailer.mp4') return { kind: 'trailer', idx: 0 };
  return null;
}
// The database is not a CDN: stop mirroring film binaries once the table is
// fat, so the project cannot be filled to its ceiling again by one busy week.
const ASSET_BUDGET_BYTES = Number(process.env.MOVIE_ASSET_BUDGET_MB || 150) * 1024 * 1024;
let assetBudget = { checked: 0, full: false };

async function assetBudgetFull() {
  if (!pool || dbBroken) return false;
  if (Date.now() - assetBudget.checked < 10 * 60 * 1000) return assetBudget.full;
  try {
    const r = await pool.query("SELECT pg_total_relation_size('movie_assets') AS n");
    assetBudget = { checked: Date.now(), full: Number(r.rows[0].n) >= ASSET_BUDGET_BYTES };
    if (assetBudget.full) console.error('movie asset mirror paused: table at budget, prune with POST /v1/admin/prune');
  } catch (e) { assetBudget = { checked: Date.now(), full: false }; }
  return assetBudget.full;
}

async function mvSaveAsset(movieId, file) {
  const k = mvAssetKind(file);
  if (!k || !pool || dbBroken) return false;
  if (await assetBudgetFull()) return false;
  try {
    const p = path.join(MOVIE_DIR, movieId, file);
    if (!fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    if (st.size > MOVIE_ASSET_MAX_BYTES) { console.error('movie asset too large for DB mirror: ' + movieId + '/' + file); return false; }
    const buf = fs.readFileSync(p);
    await pool.query('INSERT INTO movie_assets (movie_id, kind, idx, bytes) VALUES ($1,$2,$3,$4) ON CONFLICT (movie_id, kind, idx) DO UPDATE SET bytes = EXCLUDED.bytes', [movieId, k.kind, k.idx, buf]);
    return true;
  } catch (e) { console.error('movie asset mirror failed (' + movieId + '/' + file + '):', e.message); return false; }
}
// restore an asset from the DB to disk (true if restored, false if not present)
async function mvRestoreAsset(movieId, file) {
  const k = mvAssetKind(file);
  if (!k || !pool || dbBroken) return false;
  try {
    const r = await pool.query('SELECT bytes FROM movie_assets WHERE movie_id = $1 AND kind = $2 AND idx = $3', [movieId, k.kind, k.idx]);
    if (!r.rowCount || !r.rows[0].bytes) return false;
    const dir = path.join(MOVIE_DIR, movieId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), r.rows[0].bytes);
    return true;
  } catch (e) { console.error('movie asset restore failed (' + movieId + '/' + file + '):', e.message); return false; }
}
async function mvDeleteAsset(movieId, file) {
  const k = mvAssetKind(file);
  if (!k || !pool || dbBroken) return false;
  try { await pool.query('DELETE FROM movie_assets WHERE movie_id = $1 AND kind = $2 AND idx = $3', [movieId, k.kind, k.idx]); return true; }
  catch (e) { console.error('movie asset delete failed (' + movieId + '/' + file + '):', e.message); return false; }
}

// ensure an asset is on disk: returns the path, restoring from the DB mirror if needed
async function movieAssetOnDisk(movieId, file) {
  const p = path.join(MOVIE_DIR, movieId, file);
  if (fs.existsSync(p)) return p;
  if (await mvRestoreAsset(movieId, file)) return p;
  return null;
}

function movieFilePath(m, name) {
  if (!/^[\w.-]+$/.test(name)) return null;
  const p = path.join(MOVIE_DIR, m.id, name);
  if (!fs.existsSync(p)) return null;
  return p;
}

// ---- durable film storage: Cloudflare R2 -------------------------------------
// The free Render instance has no disk, so every deploy deletes finished films.
// The cut is uploaded to R2 at assembly and the key is stored on the movie, so
// the film outlives the box and streams straight from Cloudflare.
const r2crypto = require('crypto');
const R2 = {
  bucket: process.env.R2_BUCKET || '',
  account: process.env.R2_ACCOUNT_ID || '',
  keyId: process.env.R2_ACCESS_KEY_ID || '',
  secret: process.env.R2_SECRET_ACCESS_KEY || '',
  publicBase: process.env.R2_PUBLIC_BASE || '',
};

function r2Ready() { return !!(R2.bucket && R2.account && R2.keyId && R2.secret); }
function r2Host() { return R2.account + '.r2.cloudflarestorage.com'; }
function r2Hmac(key, data) { return r2crypto.createHmac('sha256', key).update(data).digest(); }
function r2Sha(data) { return r2crypto.createHash('sha256').update(data).digest('hex'); }
function r2AmzDate() { return new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''); }
function r2SigningKey(stamp) {
  return r2Hmac(r2Hmac(r2Hmac(r2Hmac('AWS4' + R2.secret, stamp), 'auto'), 's3'), 'aws4_request');
}

async function r2Put(key, body, contentType) {
  if (!r2Ready()) throw new Error('R2 is not configured');
  const amzDate = r2AmzDate();
  const stamp = amzDate.slice(0, 8);
  const host = r2Host();
  const payloadHash = r2Sha(body);
  const type = contentType || 'application/octet-stream';
  const canonicalHeaders = 'content-type:' + type + '\nhost:' + host +
    '\nx-amz-content-sha256:' + payloadHash + '\nx-amz-date:' + amzDate + '\n';
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', '/' + R2.bucket + '/' + key, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = stamp + '/auto/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, r2Sha(canonicalRequest)].join('\n');
  const signature = r2crypto.createHmac('sha256', r2SigningKey(stamp)).update(stringToSign).digest('hex');
  const res = await fetch('https://' + host + '/' + R2.bucket + '/' + key, {
    method: 'PUT',
    headers: {
      'Content-Type': type,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: 'AWS4-HMAC-SHA256 Credential=' + R2.keyId + '/' + scope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    },
    body,
    signal: AbortSignal.timeout(20 * 60 * 1000),
  });
  if (!res.ok) throw new Error('R2 upload failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
  return key;
}

function r2Presign(key, expiresSeconds) {
  const amzDate = r2AmzDate();
  const stamp = amzDate.slice(0, 8);
  const host = r2Host();
  const scope = stamp + '/auto/s3/aws4_request';
  const query = [
    'X-Amz-Algorithm=AWS4-HMAC-SHA256',
    'X-Amz-Credential=' + encodeURIComponent(R2.keyId + '/' + scope),
    'X-Amz-Date=' + amzDate,
    'X-Amz-Expires=' + String(expiresSeconds || 3600),
    'X-Amz-SignedHeaders=host',
  ].join('&');
  const canonicalRequest = ['GET', '/' + R2.bucket + '/' + key, query, 'host:' + host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, r2Sha(canonicalRequest)].join('\n');
  const signature = r2crypto.createHmac('sha256', r2SigningKey(stamp)).update(stringToSign).digest('hex');
  return 'https://' + host + '/' + R2.bucket + '/' + key + '?' + query + '&X-Amz-Signature=' + signature;
}

function r2Url(key, expiresSeconds) {
  if (!key) return null;
  if (R2.publicBase) return R2.publicBase.replace(/\/+$/, '') + '/' + key;
  if (!r2Ready()) return null;
  return r2Presign(key, expiresSeconds);
}

// best effort: a film that cannot be uploaded still exists on the box until the next restart
async function publishToR2(m) {
  if (!r2Ready() || !m || !m.id) return null;
  const p = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!p) return null;
  const key = 'films/' + m.id + '/final.mp4';
  await r2Put(key, fs.readFileSync(p), 'video/mp4');
  m.render = Object.assign({}, m.render || {}, { filmKey: key, filmPublishedAt: new Date().toISOString() });
  await mvSave(m);
  console.log('film published to R2:', key);
  return key;
}

app.get('/v1/movie/:id/file', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (m.status !== 'done') return res.status(404).json({ error: 'movie not ready (status: ' + m.status + ')' });
  const p = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!p) {
    // the box was recycled; if the cut was published, send the player to Cloudflare
    const durable = r2Url(m.render && m.render.filmKey, 3600);
    if (durable) { res.setHeader('Cache-Control', 'no-store'); return res.redirect(302, durable); }
  }
  if (!p) return res.status(404).json({ error: 'movie file missing (disk may have been recycled — rebuild from scene assets)' });
  // A phone asks for a byte range before it will show frame one. Answering 200 with
  // the whole body leaves the player on a spinner, so ranges are served properly.
  const total = fs.statSync(p).size;
  const range = String(req.headers.range || '');
  const m2 = range.match(/bytes=(\d*)-(\d*)/);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', (req.query.download === '1' ? 'attachment' : 'inline') + '; filename="' + m.title.replace(/[^\w.-]+/g, '_').slice(0, 60) + '.mp4"');
  if (m2) {
    let start = m2[1] === '' ? Math.max(0, total - parseInt(m2[2] || 0, 10)) : parseInt(m2[1], 10);
    let end = m2[1] === '' || m2[2] === '' ? total - 1 : Math.min(parseInt(m2[2], 10), total - 1);
    if (!isFinite(start) || start < 0) start = 0;
    if (!isFinite(end) || end >= total) end = total - 1;
    if (start > end) { res.status(416).setHeader('Content-Range', 'bytes */' + total); return res.end(); }
    res.status(206);
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
    res.setHeader('Content-Length', String(end - start + 1));
    return fs.createReadStream(p, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', String(total));
  fs.createReadStream(p).pipe(res);
});

app.get('/v1/movie/:id/subtitles', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const p = await movieAssetOnDisk(m.id, 'subtitles.vtt');
  if (!p) return res.status(404).json({ error: 'subtitles not ready or not found' });
  if (String(req.query.format || '').toLowerCase() === 'srt') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + m.title.replace(/[^\w.-]+/g, '_').slice(0, 60) + '.srt"');
    return res.send(vttToSrt(fs.readFileSync(p, 'utf8')));
  }
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  fs.createReadStream(p).pipe(res);
});

// ---------- re-cuts of a finished film: 9:16 and a trailer ----------
// Both are one ffmpeg pass over final.mp4 so the free 512MB instance survives.

app.post('/v1/movie/:id/re-cut', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (m.status !== 'done') return res.status(409).json({ error: 'movie is not finished (status: ' + m.status + ')' });
  const format = String((req.body || {}).format || 'vertical').toLowerCase();
  if (format !== 'vertical') return res.status(400).json({ error: 'format must be "vertical" - a 9:16 centre crop of the finished cut' });
  const src = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!src) return res.status(404).json({ error: 'the finished cut is not on disk - rebuild it with POST /v1/movie/' + m.id + '/assemble' });
  if (!(await chargeUse(req.apiKey, 1))) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.' });
  const plan = verticalPlan(m.aspect);
  const out = path.join(MOVIE_DIR, m.id, 'final-vertical.mp4');
  try {
    await execFileAsync('ffmpeg', ['-y', '-i', src, '-vf', plan.filter, '-filter_threads', '1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-threads', '1',
      '-c:a', 'copy', '-movflags', '+faststart', out],
      { maxBuffer: 1024 * 1024 * 10, timeout: 12 * 60 * 1000 });
    await mvSaveAsset(m.id, 'final-vertical.mp4');
    res.json({ movie_id: m.id, format: 'vertical', resolution: plan.W + 'x' + plan.H,
      url: '/v1/movie/' + m.id + '/vertical', seconds: m.duration || null, cost: '1 use', note: plan.note || undefined });
  } catch (e) {
    res.status(502).json({ error: 'vertical re-cut failed: ' + e.message });
  }
});

app.get('/v1/movie/:id/vertical', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const f = await movieAssetOnDisk(m.id, 'final-vertical.mp4');
  if (!f) return res.status(404).json({ error: 'no vertical cut yet - POST /v1/movie/' + m.id + '/re-cut' });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', 'attachment; filename="' + m.title.replace(/[^\w.-]+/g, '_').slice(0, 60) + '-vertical.mp4"');
  fs.createReadStream(f).pipe(res);
});

// POST /v1/movie/:id/trailer { shots?, seconds? } -> 1 use
app.post('/v1/movie/:id/trailer', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (m.status !== 'done') return res.status(409).json({ error: 'movie is not finished (status: ' + m.status + ')' });
  const src = await movieAssetOnDisk(m.id, 'final.mp4');
  if (!src) return res.status(404).json({ error: 'the finished cut is not on disk - rebuild it with POST /v1/movie/' + m.id + '/assemble' });
  const b = req.body || {};
  const plan = trailerPlan(m.scenes, { maxShots: b.shots, seconds: b.seconds });
  if (!plan.picks.length) return res.status(409).json({ error: plan.note || 'nothing to cut a trailer from' });
  if (!(await chargeUse(req.apiKey, 1))) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.' });

  // One decode of the whole film with three trims in a single filtergraph blew the
  // 512MB instance. Each pick is pulled out on its own instead, then the parts are
  // joined with a stream copy, which decodes nothing.
  const dir = path.join(MOVIE_DIR, m.id);
  const parts = [];
  try {
    for (let k = 0; k < plan.picks.length; k++) {
      const p = plan.picks[k];
      const part = path.join(dir, 'trailer-part' + k + '.mp4');
      await execFileAsync('ffmpeg', ['-y', '-ss', p.from.toFixed(2), '-t', p.seconds.toFixed(2), '-i', src,
        '-vf', 'scale=960:540,setsar=1', '-filter_threads', '1',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-threads', '1',
        '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', part],
        { maxBuffer: 1024 * 1024 * 10, timeout: 6 * 60 * 1000 });
      parts.push(part);
    }
    const listFile = path.join(dir, 'trailer-list.txt');
    fs.writeFileSync(listFile, parts.map((f) => "file '" + f + "'").join('\n'));
    const out = path.join(dir, 'trailer.mp4');
    await execFileAsync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c', 'copy', '-movflags', '+faststart', out],
      { maxBuffer: 1024 * 1024 * 10, timeout: 6 * 60 * 1000 });
    for (const f of parts.concat([listFile])) { try { fs.unlinkSync(f); } catch (e) {} }
    await mvSaveAsset(m.id, 'trailer.mp4');
    res.json({ movie_id: m.id, url: '/v1/movie/' + m.id + '/trailer',
      shots: plan.picks.map((p) => p.index + 1), seconds: trailerDuration(plan.picks, false), cost: '1 use' });
  } catch (e) {
    res.status(502).json({ error: 'trailer cut failed: ' + e.message });
  }
});

app.get('/v1/movie/:id/trailer', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const f = await movieAssetOnDisk(m.id, 'trailer.mp4');
  if (!f) return res.status(404).json({ error: 'no trailer yet - POST /v1/movie/' + m.id + '/trailer' });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', 'attachment; filename="' + m.title.replace(/[^\w.-]+/g, '_').slice(0, 60) + '-trailer.mp4"');
  fs.createReadStream(f).pipe(res);
});

// ---------- series bible: the look and the cast carry across films ----------
async function seriesOwn(id, key) {
  if (!pool || dbBroken) return null;
  try {
    const r = await pool.query('SELECT * FROM series WHERE id = $1 AND key = $2', [id, key]);
    if (!r.rowCount) return null;
    const row = r.rows[0];
    return { id: row.id, key: row.key, name: row.name, bible: row.bible || '', prompt: row.prompt || null, createdAt: row.created_at };
  } catch (e) { console.error('series lookup failed:', e.message); return null; }
}

// POST /v1/series { name, bible } -> free. The bible is the look, cast and rules
// the whole run has to obey, and it is prepended to every film made under it.
// PATCH /v1/series/:id { name?, bible?, prompt? } -> free
// A bible is a living document: correcting it must not mean creating a second
// series with the same name and splitting the films between them.
app.patch('/v1/series/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^ser_[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'that is not a series id' });
  const own = await seriesOwn(id, req.apiKey);
  if (!own) return res.status(404).json({ error: 'no such series' });
  const b = req.body || {};
  const name = b.name === undefined ? own.name : String(b.name).trim().slice(0, 80);
  const bible = b.bible === undefined ? (own.bible || '') : String(b.bible).trim().slice(0, 2000);
  const prompt = b.prompt === undefined ? (own.prompt || null) : (String(b.prompt).trim().slice(0, 600) || null);
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    await pool.query('UPDATE series SET name = $1, bible = $2, prompt = $3 WHERE id = $4 AND key = $5', [name, bible, prompt, id, req.apiKey]);
    res.json({ series_id: id, name, bible, prompt, cost: 'free' });
  } catch (e) {
    res.status(500).json({ error: 'could not update the series: ' + e.message });
  }
});

// POST /v1/series/suggestions { name?, bible?, prompt? } -> free, daily capped
// A blank bible is the hardest field in the app to fill. This proposes what is
// missing from the one you have, in lines you can tap to accept.
const BIBLE_SYSTEM = 'You help a director fill in a series bible for a small AI film studio that renders short films ' +
  'from stills and moving shots with a spoken voice-over. Reply with ONLY a JSON object: ' +
  '{"suggestions":[{"label":"...","text":"..."}]}. Exactly three suggestions. ' +
  'Each label is at most four words and names what it adds (the cast, the light, the rules, the camera, the sound). ' +
  'Each text is plain prose, between 120 and 320 characters, written to be appended to the bible as-is: ' +
  'no preamble, no bullet points, no quotation marks, no "you could" hedging. ' +
  'Suggest only what the bible below is missing or leaves vague. Never restate what is already there. ' +
  'Be concrete: name people, colours, lenses, rules. Vague taste words are useless to a renderer.';

app.post('/v1/series/suggestions', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const bible = String(b.bible || '').trim().slice(0, 2000);
  const prompt = String(b.prompt || '').trim().slice(0, 600);
  if (!name && !bible && !prompt) return res.status(400).json({ error: 'Write a name, an idea or a line of the bible first.' });
  if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'suggestions need GROQ_API_KEY or GEMINI_API_KEY on the server' });

  const daily = await mvDraftDailyUsed(req.apiKey);
  if (daily.count >= MOVIE_DRAFT_DAILY_LIMIT) {
    return res.status(429).json({ error: 'Rate limit: ' + MOVIE_DRAFT_DAILY_LIMIT + ' drafts per key per day. Try again tomorrow.', used_today: daily.count, limit: MOVIE_DRAFT_DAILY_LIMIT });
  }

  let out;
  try {
    out = await groqChatJson([
      { role: 'system', content: BIBLE_SYSTEM },
      { role: 'user', content: 'Series name: ' + (name || '(none yet)') + '.\n' +
        'The idea so far: ' + (prompt || '(none)') + '.\n' +
        'The bible so far: ' + (bible || '(empty)') + '\n' +
        'Reply with the JSON object only.' },
    ], { apiKey: process.env.GROQ_API_KEY, model: GROQ_MODEL, temperature: 0.6, max_tokens: 700 });
  } catch (e) {
    return res.status(502).json({ error: 'suggestions failed: ' + e.message });
  }
  const list = Array.isArray(out && out.suggestions) ? out.suggestions : [];
  const suggestions = list
    .map((entry) => ({
      label: String((entry && entry.label) || '').trim().slice(0, 40),
      text: String((entry && entry.text) || '').trim().slice(0, 400),
    }))
    .filter((entry) => entry.text)
    .slice(0, 4);
  if (!suggestions.length) return res.status(502).json({ error: 'the model returned nothing usable. Try again, or write it yourself.' });
  res.json({ suggestions, cost: 'free' });
});

app.post('/v1/series', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const bible = String(b.bible || '').trim().slice(0, 2000);
  const prompt = String(b.prompt || '').trim().slice(0, 600);
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (!pool || dbBroken) return res.status(503).json({ error: 'series needs the database, which is not configured' });
  const id = 'ser_' + crypto.randomUUID();
  try {
    await pool.query('INSERT INTO series (id, key, name, bible, prompt) VALUES ($1,$2,$3,$4,$5)', [id, req.apiKey, name, bible, prompt || null]);
    res.status(201).json({ series_id: id, name, bible, prompt: prompt || null, cost: 'free' });
  } catch (e) {
    res.status(500).json({ error: 'could not save the series: ' + e.message });
  }
});

app.get('/v1/series', async (req, res) => {
  if (!pool || dbBroken) return res.json({ series: [] });
  try {
    const r = await pool.query('SELECT id, name, bible, prompt, created_at FROM series WHERE key = $1 ORDER BY created_at DESC LIMIT 50', [req.apiKey]);
    res.json({ series: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/v1/series/:id', async (req, res) => {
  const sr = await seriesOwn(req.params.id, req.apiKey);
  if (!sr) return res.status(404).json({ error: 'series not found' });
  let films = [];
  try {
    const r = await pool.query("SELECT id, title, status, duration, created_at FROM movies WHERE key = $1 AND render->>'seriesId' = $2 ORDER BY created_at DESC", [req.apiKey, sr.id]);
    films = r.rows;
  } catch (e) { /* the bible still answers without the film list */ }
  res.json({ id: sr.id, name: sr.name, bible: sr.bible, films });
});

// ---------- the production package: cast, script, poster ----------
// A finished MP4 is not a deliverable. These are free to serve.

app.get('/v1/movie/:id/cast', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const cast = castOf(m.scenes);
  res.json({ movie_id: m.id, cast, note: cast.length ? undefined : 'no named dialogue in this film yet - write lines as "Name: what they say" to cast voices' });
});

app.get('/v1/movie/:id/script', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const fmt = String(req.query.format || 'md').toLowerCase();
  const safe = String(m.title || 'film').replace(/[^\w.-]+/g, '_').slice(0, 60);
  if (fmt === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + safe + '-shotlist.csv"');
    return res.send(scriptCsv(m));
  }
  if (fmt === 'json') { const poster = await movieAssetOnDisk(m.id, 'poster.jpg'); return res.json(packageFor(m, m.baseUrl || '', !!poster)); }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + safe + '.md"');
  res.send(scriptMarkdown(m));
});

app.get('/v1/movie/:id/package', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const poster = await movieAssetOnDisk(m.id, 'poster.jpg');
  const pack = packageFor(m, m.baseUrl || '', !!poster);
  const basePath = (m.baseUrl || '') + '/v1/movie/' + m.id;
  const vertical = await movieAssetOnDisk(m.id, 'final-vertical.mp4');
  const trailer = await movieAssetOnDisk(m.id, 'trailer.mp4');
  pack.deliverables.vertical = vertical ? basePath + '/vertical' : null;
  pack.deliverables.verticalAction = vertical ? null : 'POST ' + basePath + '/re-cut {"format":"vertical"}';
  pack.deliverables.trailer = trailer ? basePath + '/trailer' : null;
  pack.deliverables.trailerAction = trailer ? null : 'POST ' + basePath + '/trailer';
  pack.quality = (m.render && m.render.quality) || 'standard';
  pack.seriesId = (m.render && m.render.seriesId) || null;
  res.json(pack);
});

// POST /v1/movie/:id/poster -> 1 use. Portrait key art from the film's own look.
const POSTER_USAGE_COST = parseInt(process.env.POSTER_USAGE_COST) || 1;
app.post('/v1/movie/:id/poster', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const existing = await movieAssetOnDisk(m.id, 'poster.jpg');
  if (existing && !(req.body || {}).regenerate) return res.json({ movie_id: m.id, poster: '/v1/movie/' + m.id + '/poster', cost: '0 uses', note: 'poster already exists - pass {"regenerate":true} to replace it' });
  if (!(await chargeUse(req.apiKey, POSTER_USAGE_COST))) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT });
  const dir = path.join(MOVIE_DIR, m.id);
  fs.mkdirSync(dir, { recursive: true });
  const lead = (m.scenes || []).map(s => s.visualPrompt || '').find(Boolean) || '';
  const prompt = 'Cinematic movie poster key art, portrait, no text, no lettering. ' + String(m.title || '') + '. ' +
    String(m.style || '') + '. ' + String(lead).slice(0, 300) + '. Dramatic lighting, strong single subject, room at the top for a title.';
  const seed = movieSeedFromText(String(m.title || m.id));
  const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) + '?' + new URLSearchParams({ width: '768', height: '1152', seed: String(seed), nologo: 'true', model: 'flux' }).toString();
  try {
    await retryOnce(() => mvFetchImage(url, path.join(dir, 'poster.jpg')), 3000);
    await mvSaveAsset(m.id, 'poster.jpg');
    res.json({ movie_id: m.id, poster: '/v1/movie/' + m.id + '/poster', cost: POSTER_USAGE_COST + ' use' });
  } catch (e) {
    res.status(502).json({ error: 'poster generation failed: ' + e.message });
  }
});

app.get('/v1/movie/:id/poster', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const p = await movieAssetOnDisk(m.id, 'poster.jpg');
  if (!p) return res.status(404).json({ error: 'no poster yet - POST /v1/movie/:id/poster' });
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(p).pipe(res);
});

app.get('/v1/movie/:id/scenes/:idx/:asset', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const idx = parseInt(req.params.idx);
  if (!(idx >= 0) || idx >= (m.scenes || []).length) return res.status(404).json({ error: 'scene not found' });
  const asset = String(req.params.asset);
  const map = { image: { file: 'scene' + idx + '.jpg', type: 'image/jpeg' }, clip: { file: 'clip' + idx + '.mp4', type: 'video/mp4' }, narration: { file: 'narr' + idx + '.mp3', type: 'audio/mpeg' } };
  const spec = map[asset];
  if (!spec) return res.status(400).json({ error: 'asset must be image, clip, or narration' });
  const p = await movieAssetOnDisk(m.id, spec.file);
  if (!p) return res.status(404).json({ error: spec.file + ' not found' });
  res.setHeader('Content-Type', spec.type);
  res.setHeader('Content-Disposition', 'attachment; filename="movie-' + m.id.slice(4, 12) + '-scene' + idx + '-' + asset + '.' + spec.file.split('.').pop() + '"');
  fs.createReadStream(p).pipe(res);
});


// ---------- storyboard preview: review scenes before paying for the render ----------
// POST /v1/movie/script { story, style?, language?, sceneCount? } -> 1 use
app.post('/v1/movie/script', async (req, res) => {
  const b = req.body || {};
  const story = String(b.story || '').trim().slice(0, 4000);
  if (!story) return res.status(400).json({ error: 'story is required' });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'Script generation needs GROQ_API_KEY configured on the server' });
  const language = String(b.language || 'English').trim().slice(0, 40);
  const style = String(b.style || '').trim().slice(0, 300);
  const sceneCount = Math.min(Math.max(parseInt(b.sceneCount) || MOVIE_MAX_SCENES, 3), MOVIE_MAX_SCENES);
  const { used } = await getUsage(req.apiKey);
  if (used + 1 > FREE_MONTHLY_LIMIT) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
  let norm;
  try {
    const scenes = await retryOnce(() => groqMovieScenes(story, style, language, sceneCount), 3000);
    norm = normalizeScriptScenes(scenes);
  } catch (e) {
    return res.status(502).json({ error: 'script generation failed: ' + e.message });
  }
  if (!norm.length) return res.status(502).json({ error: 'script generation produced no usable scenes' });
  for (const sc of norm) {
    if (sc.visualPrompt) {
      const g = contentGuard(sc.visualPrompt);
      sc.visualPrompt = g.prompt;
      if (g.applied) sc.contentGuard = { applied: true, replaced: g.replaced };
    }
  }
  await addUsage(req.apiKey, 1);
  res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - 1));
  res.json({
    scenes: norm.map(sc => ({ id: sc.id, shot: sc.shot || null, visualPrompt: sc.visualPrompt, narrationText: sc.narrationText, contentGuard: sc.contentGuard || null })),
    language, suggestedVoice: movieDefaultVoice(language),
    note: 'Storyboard preview (1 use). Edit these scenes, then pass them as "scenes" to POST /v1/movie/create to render (20 uses).'
  });
});

// ---------- assembly retry: re-assemble from preserved assets (no regeneration) ----------
// POST /v1/movie/:id/assemble { musicUrl?, musicVolume?, burnSubtitles?, titleCard? } -> 1 use
// ---------- director mode: suggestions and single-shot re-shoots ----------
// Re-does one shot (still -> clip -> narration) with the movie's own render
// options, then marks the cut stale. Nothing else in the film is touched.
async function reShootScene(m, idx, patch) {
  const dir = path.join(MOVIE_DIR, m.id);
  fs.mkdirSync(dir, { recursive: true });
  const W = m.aspect === '16:9' ? 1280 : 1080;
  const H = m.aspect === '16:9' ? 720 : 1920;
  const st = (m.scenes && m.scenes[idx]) || {};
  const ro = m.render || {};
  const style = ro.style || m.style || '';
  const rate = patch.narrationRate || ro.rate || '+0%';
  const narrationText = patch.narrationText || st.narration || '';
  const guarded = contentGuard(patch.visualPrompt || st.visualPrompt || m.title);
  const visualPrompt = guarded.prompt;
  const f = movieSceneFiles(dir, idx);

  // 1. clear this shot only, on disk and in the DB mirror
  for (const file of ['scene' + idx + '.jpg', 'clip' + idx + '.mp4', 'narr' + idx + '.mp3']) {
    try { fs.unlinkSync(path.join(dir, file)); } catch (e) {}
    await mvDeleteAsset(m.id, file);
  }
  const assetBase = (m.baseUrl || '') + '/v1/movie/' + m.id + '/scenes/' + idx + '/';

  // 2. still, unless this shot's look was authored by the caller
  const authored = /^https:\/\//.test(String(st.imageSourceUrl || '')) && !/\/v1\/movie\//.test(String(st.imageSourceUrl || ''));
  const fullPrompt = [visualPrompt, style, 'cinematic film still, consistent characters and setting across all scenes'].filter(Boolean).join(', ');
  const seed = movieSeedFromText(m.characterBlock || m.title || m.id);
  try {
    if (authored && !patch.visualPrompt) {
      await retryOnce(() => mvFetchImage(st.imageSourceUrl, f.img), 3000);
    } else if (cfReady) {
      await retryAsync(async () => { const { buf } = await cfGenerateImage(fullPrompt, seed); fs.writeFileSync(f.img, buf); }, 3, 5000);
    } else {
      const params = new URLSearchParams({ width: String(W), height: String(H), nologo: 'true', seed: String(seed) });
      await retryOnce(() => mvFetchImage('https://image.pollinations.ai/prompt/' + encodeURIComponent(fullPrompt) + '?' + params, f.img), 3000);
    }
  } catch (e) {
    m.scenes[idx] = Object.assign({}, st, { imageError: e.message, visualPrompt });
    await mvSave(m);
    throw new Error('still failed: ' + e.message);
  }
  await mvSaveAsset(m.id, 'scene' + idx + '.jpg');

  // 3. the frame this shot opens on: the previous clip's last frame when the film is chained
  let startImageUrl = null;
  let startsFrom = 'scene_image';
  if (m.continuity === 'chained' && idx > 0) {
    const prevClip = movieSceneFiles(dir, idx - 1).clip;
    if (fs.existsSync(prevClip) || await mvRestoreAsset(m.id, 'clip' + (idx - 1) + '.mp4')) {
      try {
        startImageUrl = await publishImageForProvider(await lastFrameOfClip(prevClip, W, H), m.baseUrl, 'continuity frame');
        startsFrom = 'previous_clip';
      } catch (e) { console.error('re-shoot continuity frame failed:', e.message); }
    }
  }
  if (!startImageUrl) startImageUrl = await publishImageForProvider(fs.readFileSync(f.img), m.baseUrl, visualPrompt);

  // 4. animate, with the same Ken Burns fallback the pipeline uses
  const animPrompt = [visualPrompt, style].filter(Boolean).join(', ') || 'slow cinematic camera drift, subtle motion';
  let clipSource = null, clipError = null;
  if (movieI2VProviders().length) {
    try {
      const r = await retryOnce(() => movieI2VClip(startImageUrl, animPrompt, 5), 3000);
      await downloadVideoToDisk(r.videoUrl, f.clip);
      clipSource = r.model;
    } catch (e) {
      clipError = e.message; // surfaced per scene, not only in the log
      console.error('re-shoot scene ' + (idx + 1) + ' i2v failed, using Ken Burns:', e.message);
    }
  }
  if (!clipSource) { await retryOnce(() => movieKenBurns(f.img, f.clip, 5, W, H, idx), 2000); clipSource = 'ken_burns'; }
  await mvSaveAsset(m.id, 'clip' + idx + '.mp4');

  // 5. narration at the requested pace
  let narrationError = null, narrDur = null;
  if (narrationText) {
    try {
      const cast = spokenLine(narrationText, m.narratorVoice, m.language, castForMovie(m));
      await retryOnce(() => speakText(cast.text, cast.voice, rate, f.narr), 2000);
      await mvSaveAsset(m.id, 'narr' + idx + '.mp3');
      try { narrDur = await mediaDuration(f.narr); } catch (e) {}
    } catch (e) { narrationError = 'narration failed: ' + e.message; }
  }

  m.scenes[idx] = Object.assign({}, st, {
    visualPrompt, narration: narrationText || null,
    contentGuard: guarded.applied ? { applied: true, replaced: guarded.replaced } : (st.contentGuard || null),
    imageUrl: assetBase + 'image', clipUrl: assetBase + 'clip',
    narrationUrl: fs.existsSync(f.narr) ? assetBase + 'narration' : null,
    clipSource, clipError, startsFrom, imageError: null, narrationError,
    narrationDuration: narrDur, reShotAt: new Date().toISOString()
  });

  // the cut on disk no longer matches the shots
  for (const file of ['final.mp4', 'subtitles.vtt']) {
    try { fs.unlinkSync(path.join(dir, file)); } catch (e) {}
    await mvDeleteAsset(m.id, file);
  }
  m.duration = null;
  m.assemblyStale = true;
  m.status = 'partial';
  m.step = 're-shot';
  m.error = null;
  await mvSave(m);
}

// GET /v1/movie/:id/suggestions -> free, rule-based, every item carries a call
app.get('/v1/movie/:id/suggestions', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  const suggestions = buildSuggestions(m);
  res.json({
    movie_id: m.id,
    status: m.status,
    suggestions,
    count: suggestions.length,
    note: suggestions.length ? 'each suggestion carries a call you can make as-is' : 'nothing to fix on this film'
  });
});

// POST /v1/movie/:id/re-shoot { scene, visualPrompt?, narrationText?, narrationRate? } -> 1 use
app.post('/v1/movie/:id/re-shoot', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (['queued', 'scripting', 'processing', 'assembling'].includes(m.status)) {
    return res.status(409).json({ error: 'movie is still processing (' + m.status + ') - wait for it to finish first' });
  }
  const scenes = Array.isArray(m.scenes) ? m.scenes : [];
  const idx = parseInt((req.body || {}).scene, 10) - 1;
  if (!isFinite(idx) || idx < 0 || idx >= scenes.length) {
    return res.status(400).json({ error: 'scene must be 1..' + scenes.length });
  }
  const { used } = await getUsage(req.apiKey);
  if (used + MOVIE_RESHOOT_COST > FREE_MONTHLY_LIMIT) {
    return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
  }
  await addUsage(req.apiKey, MOVIE_RESHOOT_COST);
  const b = req.body || {};
  const patch = {
    visualPrompt: b.visualPrompt ? String(b.visualPrompt).trim().slice(0, 600) : null,
    narrationText: b.narrationText ? String(b.narrationText).trim().slice(0, 600) : null,
    narrationRate: /^-?\d+%$/.test(String(b.narrationRate || '')) ? String(b.narrationRate) : null
  };
  m.status = 'partial';
  m.step = 're-shoot';
  m.error = null;
  await mvSave(m);
  movieEnqueue('reshoot:' + m.id + ':' + idx, async () => {
    try { await reShootScene(m, idx, patch); }
    catch (e) { console.error('re-shoot failed (' + m.id + ' scene ' + (idx + 1) + '):', e.message); m.error = 're-shoot failed: ' + e.message; await mvSave(m); }
    fireMovieWebhook(m);
  });
  res.status(202).json({
    movie_id: m.id, scene: idx + 1, status: 're-shooting', poll: '/v1/movie/' + m.id,
    cost: MOVIE_RESHOOT_COST + ' use',
    note: 'one shot only; call /v1/movie/' + m.id + '/assemble when the shots are right'
  });
});

app.post('/v1/movie/:id/assemble', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (['queued', 'scripting', 'processing', 'assembling'].includes(m.status)) {
    return res.status(409).json({ error: 'movie is still processing (' + m.status + ') — wait for it to finish first' });
  }
  const dir = path.join(MOVIE_DIR, m.id);
  let clipCount = 0;
  if (Array.isArray(m.scenes)) for (let i = 0; i < m.scenes.length; i++) if (fs.existsSync(movieSceneFiles(dir, i).clip)) clipCount++;
  if (!clipCount) return res.status(400).json({ error: 'no scene clips on disk for this movie — create a new movie instead' });
  const b = req.body || {};
  const musicUrl = /^(https:\/\/|http:\/(localhost|127\.0\.0\.1))/.test(String(b.musicUrl || '')) ? String(b.musicUrl) : null;
  const musicVolume = Math.min(Math.max(parseFloat(b.musicVolume) || 0.3, 0.05), 1);
  const burnSubtitles = !!(b.burnSubtitles || b.burnSubs);
  const titleCard = !!b.titleCard;
  const crossfade = b.crossfade === undefined ? true : !!b.crossfade;
  const W = m.aspect === '16:9' ? 1280 : 1080;
  const H = m.aspect === '16:9' ? 720 : 1920;
  const { used } = await getUsage(req.apiKey);
  if (used + 1 > FREE_MONTHLY_LIMIT) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });
  await addUsage(req.apiKey, 1);
  m.status = 'assembling'; m.progress = 50; m.error = null;
  await mvSave(m);
  movieEnqueue('assemble:' + m.id, async () => {
    try {
      let musicFile = null;
      if (musicUrl) {
        musicFile = path.join(dir, 'music.mp3');
        try { await retryOnce(() => downloadVideoToDisk(musicUrl, musicFile), 2000); }
        catch (e) { musicFile = null; m.musicNote = 'music download failed, rendered without music: ' + e.message; }
      } else if (fs.existsSync(path.join(dir, 'music.mp3'))) {
        musicFile = path.join(dir, 'music.mp3');
      }
      m.step = 'assembly';
      m.duration = await assembleMovie(m, dir, { W, H, musicFile, musicVolume, burnSubtitles, titleCard, crossfade, onProgress: (f) => { m.progress = Math.round(50 + 45 * f); } });
      m.status = 'done'; m.progress = 100; m.error = null;
      m.assemblyStale = false; // the cut now matches the shots
      await mvSave(m);
      fireMovieWebhook(m);
    } catch (e) {
      m.status = 'partial'; m.error = 're-assembly failed: ' + e.message;
      await mvSave(m);
      fireMovieWebhook(m);
    }
  });
  res.status(202).json({ movie_id: m.id, status: 'assembling', poll: '/v1/movie/' + m.id, note: 're-assembling from preserved scene assets (no regeneration, 1 use)' });
});

// ---------- cleanup: free the persistent disk ----------
app.delete('/v1/movie/:id', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  memoryMovies.delete(m.id);
  if (pool && !dbBroken) {
    try { await pool.query('DELETE FROM movies WHERE id = $1', [m.id]); await pool.query('DELETE FROM movie_assets WHERE movie_id = $1', [m.id]); }
    catch (e) { console.error('movie db delete failed:', e.message); }
  }
  try { fs.rmSync(path.join(MOVIE_DIR, m.id), { recursive: true, force: true }); } catch (e) {}
  res.json({ deleted: true, id: m.id });
});


// ---------- movie dubbing: re-narrate a finished movie in another language ----------
// POST /v1/movie/:id/dub { language, narratorVoice?, narrationRate?, scenes?, musicVolume?, titleCard?, burnSubtitles?, webhook? } -> 10 uses
// Reuses the source movie's scene clips (no re-generation). Narration is
// translated by the LLM unless explicit "scenes":[{narrationText}] lines are
// given, then re-spoken with an edge-tts voice for the target language and
// re-assembled with subtitles in the new language.
const DUB_USAGE_COST = parseInt(process.env.DUB_USAGE_COST) || 10;
const DUB_VOICES = {
  arabic: 'ar-SA-HamedNeural', ar: 'ar-SA-HamedNeural',
  french: 'fr-FR-HenriNeural', fr: 'fr-FR-HenriNeural',
  spanish: 'es-ES-AlvaroNeural', es: 'es-ES-AlvaroNeural',
  german: 'de-DE-KillianNeural', de: 'de-DE-KillianNeural',
  swahili: 'sw-KE-RafiqNeural', sw: 'sw-KE-RafiqNeural',
  english: 'en-US-GuyNeural', en: 'en-US-GuyNeural'
};
function dubVoice(language) { return DUB_VOICES[String(language || '').trim().toLowerCase()] || 'en-US-GuyNeural'; }

async function groqTranslateNarrations(narrations, language) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY is not configured on the server (needed when explicit scenes are not provided)');
  const sys = 'You are a professional film narration translator. Translate each numbered narration line into ' + language + '. ' +
    'Keep the meaning, tone and length close to the original so each line still fits its scene as spoken narration. ' +
    'Reply with ONLY a JSON object: {"lines":["...","..."]} with exactly ' + narrations.length + ' strings in the same order. No commentary.';
  const body = { model: GROQ_MODEL, messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify({ lines: narrations }) }], temperature: 0.3, max_tokens: 2500, response_format: { type: 'json_object' } };
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'StudioAPI/1.0' },
    body: JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.message) || 'Groq request failed');
  const txt = d.choices[0].message.content;
  let parsed = null;
  try { parsed = JSON.parse(txt); } catch (e) {
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch (e2) {} }
  }
  const lines = parsed && (Array.isArray(parsed.lines) ? parsed.lines : null);
  if (!lines || lines.length !== narrations.length) throw new Error('translation count mismatch (expected ' + narrations.length + ' lines)');
  return lines.map(l => String(l || '').trim().slice(0, 400));
}

app.post('/v1/movie/:id/dub', async (req, res) => {
  const m = await mvOwn(req.params.id, req.apiKey);
  if (!m) return res.status(404).json({ error: 'movie not found' });
  if (['queued', 'scripting', 'processing', 'assembling'].includes(m.status)) {
    return res.status(409).json({ error: 'movie is still processing (' + m.status + ') — wait for it to finish first' });
  }
  const srcDir = path.join(MOVIE_DIR, m.id);
  const idxs = (m.scenes || []).map((s, i) => i).filter(i => fs.existsSync(movieSceneFiles(srcDir, i).clip));
  if (!idxs.length) return res.status(400).json({ error: 'source movie has no scene clips on disk — nothing to dub (create a new movie instead)' });

  const b = req.body || {};
  const language = String(b.language || '').trim().slice(0, 40);
  if (!language) return res.status(400).json({ error: 'language is required (e.g. "Arabic", "French")' });
  const voice = VOICE_RE.test(String(b.narratorVoice || '')) ? String(b.narratorVoice) : dubVoice(language);
  const rate = /^-?\d+%$/.test(String(b.narrationRate || '')) ? String(b.narrationRate) : '+0%';
  const hook = /^(https:\/\/|http:\/(localhost|127\.0\.0\.1))/.test(String(b.webhook || '')) ? String(b.webhook) : null;
  const musicVolume = Math.min(Math.max(parseFloat(b.musicVolume) || 0.3, 0.05), 1);
  const burnSubtitles = !!(b.burnSubtitles || b.burnSubs);
  const titleCard = b.titleCard === undefined ? false : !!b.titleCard;
  const crossfade = b.crossfade === undefined ? true : !!b.crossfade;

  // explicit translations skip the LLM entirely (offline/localized workflows)
  const explicit = Array.isArray(b.scenes) ? b.scenes : null;
  if (explicit && explicit.length && !explicit.some(s => s && String((s.narrationText || '')).trim())) {
    return res.status(400).json({ error: 'scenes provided but no narrationText found — pass one narrationText per scene' });
  }
  if (!explicit && !process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: 'Dubbing without explicit "scenes" translations needs GROQ_API_KEY configured on the server' });
  }

  // dubs share the daily creation limit: heavy TTS + assembly work
  const daily = await movieDailyUsed(req.apiKey);
  if (daily.count >= MOVIE_DAILY_LIMIT) {
    return res.status(429).json({ error: 'Rate limit: ' + MOVIE_DAILY_LIMIT + ' movie creations/dubs per key per day. Try again tomorrow.', used_today: daily.count, limit: MOVIE_DAILY_LIMIT });
  }
  const { used } = await getUsage(req.apiKey);
  if (used + DUB_USAGE_COST > FREE_MONTHLY_LIMIT) return res.status(429).json({ error: 'Free monthly limit reached (' + FREE_MONTHLY_LIMIT + ' operations). Email support to upgrade.', limit: FREE_MONTHLY_LIMIT, used });

  let translations = null;
  if (explicit && explicit.length) {
    translations = idxs.map((i, k) => (explicit[k] && String((explicit[k].narrationText || '')).trim()) || null);
  } else {
    try {
      translations = await retryOnce(() => groqTranslateNarrations(idxs.map(i => m.scenes[i].narration || ''), language), 3000);
    } catch (e) {
      return res.status(502).json({ error: 'translation failed: ' + e.message });
    }
  }

  await addUsage(req.apiKey, DUB_USAGE_COST);
  const id = 'mov_' + crypto.randomUUID();
  const dubBaseUrl = 'https://' + req.get('host');
  const dub = {
    id, key: m.key, title: String(m.title).slice(0, 140) + ' [' + language + ']',
    status: 'dubbing', progress: 0, error: null, language, style: m.style,
    aspect: m.aspect, narratorVoice: voice, webhook: hook, dubOf: m.id,
    duration: null, createdAt: new Date().toISOString(), baseUrl: dubBaseUrl,
    // storyboard visible right away; narration filled per scene below; asset
    // URLs point at the dub's own copied files
    scenes: idxs.map((i, k) => ({ ...m.scenes[i], narration: null, duration: null, narrationError: null,
      imageUrl: dubBaseUrl + '/v1/movie/' + id + '/scenes/' + k + '/image',
      clipUrl: dubBaseUrl + '/v1/movie/' + id + '/scenes/' + k + '/clip',
      narrationUrl: dubBaseUrl + '/v1/movie/' + id + '/scenes/' + k + '/narration' }))
  };
  await mvSave(dub);
  res.setHeader('X-Usage-Remaining', Math.max(0, FREE_MONTHLY_LIMIT - used - DUB_USAGE_COST));
  res.status(202).json({ movie_id: id, status: 'dubbing', poll: '/v1/movie/' + id, dub_of: m.id, language, narratorVoice: voice, cost: DUB_USAGE_COST + ' uses' });

  movieEnqueue('dub:' + id, async () => {
    try {
      const dir = path.join(MOVIE_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      const W = dub.aspect === '16:9' ? 1280 : 1080;
      const H = dub.aspect === '16:9' ? 720 : 1920;
      const per = 74 / dub.scenes.length;
      dub.totalScenes = dub.scenes.length; dub.currentScene = 0; dub.step = 'narration';
      for (let k = 0; k < idxs.length; k++) {
        const i = idxs[k];
        dub.currentScene = k + 1;
        const src = movieSceneFiles(srcDir, i), dst = movieSceneFiles(dir, k);
        fs.copyFileSync(src.clip, dst.clip)
        await mvSaveAsset(dub.id, 'clip' + k + '.mp4');
        if (fs.existsSync(src.img)) fs.copyFileSync(src.img, dst.img);
        const text = (translations[k] || m.scenes[i].narration || '').trim();
        dub.scenes[k].narration = text;
        if (text) {
          try { await speakText(text, voice, rate, dst.narr); await mvSaveAsset(dub.id, 'narr' + k + '.mp3'); }
          catch (e) { dub.scenes[k].narrationError = e.message; }
        }
        dub.progress = Math.round(6 + per * (k + 1));
        await mvSave(dub);
      }
      // keep the source movie's music bed if it has one on disk
      let musicFile = null;
      const srcMusic = path.join(srcDir, 'music.mp3');
      if (fs.existsSync(srcMusic)) { musicFile = path.join(dir, 'music.mp3'); try { fs.copyFileSync(srcMusic, musicFile); } catch (e) { musicFile = null; } }
      dub.status = 'assembling'; dub.step = 'assembly'; dub.progress = 82;
      await mvSave(dub);
      dub.duration = await assembleMovie(dub, dir, {
        W, H, musicFile, musicVolume, burnSubtitles, titleCard, crossfade,
        onProgress: (f) => { dub.progress = Math.round(82 + 13 * f); }
      });
      await mvSaveAsset(dub.id, 'final.mp4');
      await mvSaveAsset(dub.id, 'subtitles.vtt');
      dub.status = 'done'; dub.progress = 100; dub.error = null;
      await mvSave(dub);
      fireMovieWebhook(dub);
    } catch (e) {
      dub.status = 'partial'; dub.error = 'dub failed: ' + e.message;
      await mvSave(dub);
      fireMovieWebhook(dub);
    }
  });
});

// ---------- start ----------
initDb()
  .then(() => {
    app.listen(PORT, () => { console.log(`studio-api listening on port ${PORT}`); resumeUnfinishedMovies(); });
  })
  .catch((e) => {
    console.error('DB init failed, starting without DB keys:', e.message);
    app.listen(PORT, () => { console.log(`studio-api listening on port ${PORT} (no DB)`); resumeUnfinishedMovies(); });
  });
