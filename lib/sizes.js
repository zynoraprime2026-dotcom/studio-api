'use strict';

// Frame sizes for /v1/video/render.
//
// Width used to be a two-value switch (1280/1920 meant widescreen, anything else meant
// 1080x1920), so a square post or a 4:5 Instagram clip could not be requested at all.
// `aspect` now names the shape directly, and explicit width+height still wins for callers
// that know what they want.
const RENDER_SIZES = {
  vertical: { W: 1080, H: 1920 },
  portrait: { W: 1080, H: 1920 },
  '9:16': { W: 1080, H: 1920 },
  reels: { W: 1080, H: 1920 },
  shorts: { W: 1080, H: 1920 },
  tiktok: { W: 1080, H: 1920 },
  status: { W: 1080, H: 1920 },
  wide: { W: 1280, H: 720 },
  landscape: { W: 1280, H: 720 },
  '16:9': { W: 1280, H: 720 },
  youtube: { W: 1280, H: 720 },
  square: { W: 1080, H: 1080 },
  '1:1': { W: 1080, H: 1080 },
  feed: { W: 1080, H: 1350 },
  '4:5': { W: 1080, H: 1350 },
  instagram: { W: 1080, H: 1350 },
};

const MIN_SIDE = 256;
const MAX_SIDE = 1920;

/** Even numbers only: H.264 needs them, and an odd width fails the whole render. */
const even = (n) => Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.round(n / 2) * 2));

function resolveRenderSize(body) {
  const b = body || {};
  const aspect = String(b.aspect || '').toLowerCase().trim();
  if (aspect) {
    if (!RENDER_SIZES[aspect]) {
      const known = Object.keys(RENDER_SIZES).join(', ');
      const error = new Error(`unknown aspect '${b.aspect}'. Use one of: ${known}, or pass width and height`);
      error.status = 400;
      throw error;
    }
    return { ...RENDER_SIZES[aspect], aspect };
  }

  const width = parseInt(b.width, 10) || 0;
  const height = parseInt(b.height, 10) || 0;
  if (width && height) return { W: even(width), H: even(height), aspect: 'custom' };

  // Legacy mapping, kept so existing callers keep the frames they used to get.
  const isWidescreen = width === 1920 || width === 1280;
  return isWidescreen ? { W: 1280, H: 720, aspect: '16:9' } : { W: 1080, H: 1920, aspect: '9:16' };
}

module.exports = { RENDER_SIZES, resolveRenderSize };
