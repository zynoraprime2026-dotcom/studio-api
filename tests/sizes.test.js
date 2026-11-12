const { test } = require('node:test');
const assert = require('node:assert');
const { resolveRenderSize, RENDER_SIZES } = require('../lib/sizes');

test('aspect names the shape: vertical, square, 4:5, 16:9', () => {
  assert.deepStrictEqual(resolveRenderSize({ aspect: '9:16' }), { W: 1080, H: 1920, aspect: '9:16' });
  assert.deepStrictEqual(resolveRenderSize({ aspect: 'square' }), { W: 1080, H: 1080, aspect: 'square' });
  assert.deepStrictEqual(resolveRenderSize({ aspect: '4:5' }), { W: 1080, H: 1350, aspect: '4:5' });
  assert.deepStrictEqual(resolveRenderSize({ aspect: 'youtube' }), { W: 1280, H: 720, aspect: 'youtube' });
  assert.deepStrictEqual(resolveRenderSize({ aspect: ' INSTAGRAM ' }), { W: 1080, H: 1350, aspect: 'instagram' });
});

test('an unknown aspect is refused, with the valid names listed', () => {
  assert.throws(() => resolveRenderSize({ aspect: 'triangle' }), (e) => {
    assert.strictEqual(e.status, 400);
    assert.match(e.message, /unknown aspect 'triangle'/);
    assert.match(e.message, /4:5/);
    return true;
  });
});

test('legacy width still means what it always meant', () => {
  assert.deepStrictEqual(resolveRenderSize({ width: 1280 }), { W: 1280, H: 720, aspect: '16:9' });
  assert.deepStrictEqual(resolveRenderSize({ width: 1920 }), { W: 1280, H: 720, aspect: '16:9' });
  assert.deepStrictEqual(resolveRenderSize({}), { W: 1080, H: 1920, aspect: '9:16' });
  assert.deepStrictEqual(resolveRenderSize(), { W: 1080, H: 1920, aspect: '9:16' });
});

test('explicit sizes are honoured, evened for H.264 and clamped to sane bounds', () => {
  assert.deepStrictEqual(resolveRenderSize({ width: 1080, height: 1351 }), { W: 1080, H: 1352, aspect: 'custom' });
  assert.deepStrictEqual(resolveRenderSize({ width: 100, height: 100 }), { W: 256, H: 256, aspect: 'custom' });
  assert.deepStrictEqual(resolveRenderSize({ width: 4000, height: 4000 }), { W: 1920, H: 1920, aspect: 'custom' });
  const sizes = Object.values(RENDER_SIZES);
  assert.ok(sizes.every((s) => s.W % 2 === 0 && s.H % 2 === 0), 'every named shape is even-sided');
});
