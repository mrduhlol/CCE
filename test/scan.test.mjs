import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerLayout, scanRegister } from '../public/scan.mjs';

test('register layout has expected dimensions and bounded boxes for 0, 1 and 42 rows', () => {
  for (const count of [0, 1, 42]) {
    const layout = registerLayout(count);
    assert.equal(layout.width, 794); assert.equal(layout.height, 1123); assert.equal(layout.maxRows, 42);
    assert.deepEqual(layout.markArea, { x: 599, y: 138, w: 116, h: count * 22 + 12 });
    assert.equal(layout.rows.length, count);
    for (const [i, row] of layout.rows.entries()) {
      assert.deepEqual(row.boxes, [611, 685].map(x => ({ x, y: 146 + i * 22, w: 18, h: 18 })));
      for (const box of [...row.boxes, row.nameArea, layout.markArea]) {
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= layout.width && box.y + box.h <= layout.height);
      }
    }
  }
  for (const count of [-1, 1.5, 43, NaN]) assert.throws(() => registerLayout(count), RangeError);
});

test('scan rejects invalid image, roster, student IDs and page corners', () => {
  const image = { width: 794, height: 1123 };
  const corners = [[0, 0], [794, 0], [794, 1123], [0, 1123]];
  for (const invalid of [null, {}, { width: 0, height: 1 }, { width: NaN, height: 1 }])
    assert.throws(() => scanRegister(invalid, corners, []), TypeError);
  assert.throws(() => scanRegister(image, corners, null), TypeError);
  for (const id of [null, {}, '', NaN]) assert.throws(() => scanRegister(image, corners, [id]), TypeError);
  for (const invalid of [[], [[0, 0]], [[-1, 0], ...corners.slice(1)],
    [[0, 0], [0, 1123], [794, 1123], [794, 0]], [[0, 0], [794, 0], [100, 100], [0, 1123]]])
    assert.throws(() => scanRegister(image, invalid, []), RangeError);
});

test('synthetic register detects present, absent, both and neither marks', () => {
  const layout = registerLayout(4), pixels = new Uint8ClampedArray(layout.width * layout.height * 4).fill(255);
  const black = (x, y) => { const p = (y * layout.width + x) * 4; pixels[p] = pixels[p + 1] = pixels[p + 2] = 0; };
  for (const [rowIndex, row] of layout.rows.entries()) for (const [column, box] of row.boxes.entries()) {
    for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) {
      if (x === box.x || y === box.y || x === box.x + box.w - 1 || y === box.y + box.h - 1 ||
          ((rowIndex === 0 && column === 0 || rowIndex === 1 && column === 1 || rowIndex === 2) &&
            x >= box.x + 5 && x < box.x + 13 && y >= box.y + 5 && y < box.y + 13)) black(x, y);
    }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {}, getImageData: () => ({ data: pixels }) }) }) };
  try {
    const results = scanRegister({ width: layout.width, height: layout.height },
      [[0, 0], [layout.width, 0], [layout.width, layout.height], [0, layout.height]], ['a', 'b', 'c', 'd']);
    assert.deepEqual(results.map(({ studentId, status, flagged }) => ({ studentId, status, flagged })), [
      { studentId: 'a', status: 'present', flagged: false }, { studentId: 'b', status: 'absent', flagged: false },
      { studentId: 'c', status: null, flagged: true }, { studentId: 'd', status: null, flagged: true },
    ]);
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});
