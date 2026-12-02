/**
 * Printable A4 register and local optical mark reader.
 *
 * Draw the register with an SVG viewBox or canvas of layout.width × layout.height.
 * Keep that aspect ratio and the full page, including its margins. The teacher
 * selects the four edges' intersections on the photographed sheet. Draw each
 * row's two rectangles (P then A) with a black layout.strokeWidth outline on
 * white paper. Keep layout.markArea clear of other ink, including grid lines,
 * and put student names in row.nameArea. Draw the roster in its original order.
 *
 * scanRegister accepts a decoded image or a canvas drawable by drawImage,
 * four source-pixel points ({x,y} or [x,y]) clockwise from the top left,
 * and the ordered roster (IDs or objects with id or studentId). It returns
 * one result per student. Result box coordinates are fractions of the
 * rectified page, in P then A order. With {preview: true}, the returned array
 * also has a non-enumerable previewDataUrl property containing the rectified
 * page PNG. Request the preview on the main thread. An invalid page selection
 * throws. Unreadable rows are flagged.
 */

const PAGE_WIDTH = 794;
const PAGE_HEIGHT = 1123;
const FIRST_ROW_Y = 144;
const ROW_HEIGHT = 22;
const BOTTOM_MARGIN = 44;
const MAX_ROWS = Math.floor((PAGE_HEIGHT - FIRST_ROW_Y - BOTTOM_MARGIN) / ROW_HEIGHT);
const BOX_SIZE = 18;
const PRESENT_X = 611;
const ABSENT_X = 685;
const STROKE_WIDTH = 1.6;
const ALIGNMENT_RADIUS = 3;
const MAX_SOURCE_SIDE = 2400;

export function registerLayout(rowCount) {
  if (!Number.isInteger(rowCount) || rowCount < 0 || rowCount > MAX_ROWS) {
    throw new RangeError(`A register page supports 0 to ${MAX_ROWS} students.`);
  }

  return {
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    maxRows: MAX_ROWS,
    strokeWidth: STROKE_WIDTH,
    markArea: {
      x: PRESENT_X - 12,
      y: FIRST_ROW_Y - 6,
      w: ABSENT_X - PRESENT_X + BOX_SIZE + 24,
      h: rowCount * ROW_HEIGHT + 12,
    },
    rows: Array.from({ length: rowCount }, (_, index) => {
      const y = FIRST_ROW_Y + index * ROW_HEIGHT;
      return {
        nameArea: { x: 46, y, w: 532, h: ROW_HEIGHT },
        boxes: [PRESENT_X, ABSENT_X].map((x) => ({
          x, y: y + (ROW_HEIGHT - BOX_SIZE) / 2, w: BOX_SIZE, h: BOX_SIZE,
        })),
      };
    }),
  };
}

function pageProjection(corners, width, height) {
  if (!Array.isArray(corners) || corners.length !== 4) {
    throw new RangeError('Select four page corners clockwise from the top left.');
  }

  const points = Array.from(corners, (corner) => {
    const [x, y] = Array.isArray(corner) ? corner : [corner?.x, corner?.y];
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > width || y < 0 || y > height) {
      throw new RangeError('Each page corner must be inside the source image.');
    }
    return { x: x / width, y: y / height };
  });

  for (let index = 0; index < 4; index++) {
    const start = points[index];
    const middle = points[(index + 1) % 4];
    const end = points[(index + 2) % 4];
    const cross = (middle.x - start.x) * (end.y - middle.y) -
      (middle.y - start.y) * (end.x - middle.x);
    if (cross <= 1e-7) {
      throw new RangeError('Select four distinct page corners clockwise from the top left.');
    }
  }

  // Project the unit square to the selected quadrilateral using a homography.
  const [topLeft, topRight, bottomRight, bottomLeft] = points;
  const dx1 = topRight.x - bottomRight.x;
  const dx2 = bottomLeft.x - bottomRight.x;
  const dx3 = topLeft.x - topRight.x + bottomRight.x - bottomLeft.x;
  const dy1 = topRight.y - bottomRight.y;
  const dy2 = bottomLeft.y - bottomRight.y;
  const dy3 = topLeft.y - topRight.y + bottomRight.y - bottomLeft.y;
  const determinant = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / determinant;
  const h = (dx1 * dy3 - dx3 * dy1) / determinant;

  const a = topRight.x - topLeft.x + g * topRight.x;
  const b = bottomLeft.x - topLeft.x + h * bottomLeft.x;
  const d = topRight.y - topLeft.y + g * topRight.y;
  const e = bottomLeft.y - topLeft.y + h * bottomLeft.y;
  return { a, b, c: topLeft.x, d, e, f: topLeft.y, g, h };
}

function canvasContext(width, height) {
  const canvas = globalThis.document?.createElement('canvas') ??
    new OffscreenCanvas(width, height);
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('The browser could not create a 2D canvas.');
  return context;
}

function rectify(image, width, height, projection, preview) {
  const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(width, height));
  const sourceWidth = Math.max(1, Math.round(width * scale));
  const sourceHeight = Math.max(1, Math.round(height * scale));
  const source = canvasContext(sourceWidth, sourceHeight);
  source.fillStyle = '#fff';
  source.fillRect(0, 0, sourceWidth, sourceHeight);
  source.drawImage(image, 0, 0, sourceWidth, sourceHeight);
  const rgba = source.getImageData(0, 0, sourceWidth, sourceHeight).data;
  const gray = new Uint8Array(sourceWidth * sourceHeight);
  for (let index = 0; index < gray.length; index++) {
    const pixel = index * 4;
    gray[index] = (rgba[pixel] * 77 + rgba[pixel + 1] * 150 + rgba[pixel + 2] * 29) >> 8;
  }

  const page = new Uint8Array(PAGE_WIDTH * PAGE_HEIGHT);
  const { a, b, c, d, e, f, g, h } = projection;
  for (let y = 0; y < PAGE_HEIGHT; y++) {
    const v = (y + 0.5) / PAGE_HEIGHT;
    for (let x = 0; x < PAGE_WIDTH; x++) {
      const u = (x + 0.5) / PAGE_WIDTH;
      const denominator = g * u + h * v + 1;
      const sx = Math.max(0, Math.min(sourceWidth - 1, (a * u + b * v + c) * sourceWidth / denominator - 0.5));
      const sy = Math.max(0, Math.min(sourceHeight - 1, (d * u + e * v + f) * sourceHeight / denominator - 0.5));
      const left = Math.floor(sx);
      const top = Math.floor(sy);
      const right = Math.min(left + 1, sourceWidth - 1);
      const bottom = Math.min(top + 1, sourceHeight - 1);
      const closest = gray[top * sourceWidth + left];
      const upper = closest + (gray[top * sourceWidth + right] - closest) * (sx - left);
      const lowerLeft = gray[bottom * sourceWidth + left];
      const lower = lowerLeft + (gray[bottom * sourceWidth + right] - lowerLeft) * (sx - left);
      page[y * PAGE_WIDTH + x] = Math.round(upper + (lower - upper) * (sy - top));
    }
  }

  let previewDataUrl;
  if (preview) {
    const context = canvasContext(PAGE_WIDTH, PAGE_HEIGHT);
    const pixels = context.createImageData(PAGE_WIDTH, PAGE_HEIGHT);
    for (let index = 0; index < page.length; index++) {
      const pixel = index * 4;
      pixels.data[pixel] = pixels.data[pixel + 1] = pixels.data[pixel + 2] = page[index];
      pixels.data[pixel + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    previewDataUrl = context.canvas.toDataURL('image/png');
  }

  return { page, sourceWidth, sourceHeight, previewDataUrl };
}

function hasReadableSize(box, projection, width, height) {
  const { x, y, w, h } = box;
  if (x < 0 || y < 0 || x + w >= PAGE_WIDTH || y + h >= PAGE_HEIGHT) return false;
  const project = (pageX, pageY) => {
    const u = pageX / PAGE_WIDTH;
    const v = pageY / PAGE_HEIGHT;
    const { a, b, c, d, e, f, g, h } = projection;
    const denominator = g * u + h * v + 1;
    return {
      x: (a * u + b * v + c) * width / denominator,
      y: (d * u + e * v + f) * height / denominator,
    };
  };
  const points = [project(x, y), project(x + w, y), project(x + w, y + h), project(x, y + h)];
  return points.every((point, index) => {
    const next = points[(index + 1) % 4];
    return point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height &&
      Math.hypot(next.x - point.x, next.y - point.y) >= 7;
  });
}

function locateBox(page, box) {
  const { x, y, w, h } = box;
  const pixel = (px, py) => page[py * PAGE_WIDTH + px];
  // Sample paper on both sides. Above and below is another row's box.
  const background = [];
  for (let offset = 3; offset < h - 2; offset++) {
    background.push(pixel(x - 7, y + offset), pixel(x + w + 7, y + offset));
  }
  background.sort((a, b) => a - b);
  const paper = background[Math.floor(background.length / 2)];
  if (paper < 55) return null;
  const borderCutoff = paper - Math.max(26, paper * 0.16);
  let best = null;

  for (let dy = -ALIGNMENT_RADIUS; dy <= ALIGNMENT_RADIUS; dy++) {
    for (let dx = -ALIGNMENT_RADIUS; dx <= ALIGNMENT_RADIUS; dx++) {
      const left = x + dx;
      const top = y + dy;
      const right = left + w - 1;
      const bottom = top + h - 1;
      const sides = [0, 0, 0, 0];
      let contrast = 0;
      for (let offset = 3; offset < BOX_SIZE - 3; offset++) {
        const edge = [
          pixel(left, top + offset), pixel(right, top + offset),
          pixel(left + offset, top), pixel(left + offset, bottom),
        ];
        for (let side = 0; side < edge.length; side++) {
          if (edge[side] < borderCutoff) sides[side]++;
          contrast += Math.max(0, paper - edge[side]);
        }
      }
      const edgeLength = BOX_SIZE - 6;
      if (sides.some((count) => count < edgeLength * 0.42)) continue;
      const cover = sides.reduce((total, count) => total + count, 0);
      if (cover < edgeLength * 4 * 0.66) continue;
      const score = cover + contrast / 255 - 0.1 * (Math.abs(dx) + Math.abs(dy));
      if (!best || score > best.score) best = { x: left, y: top, w, h, paper, score };
    }
  }
  return best;
}

function readMark(page, { x, y, w, h, paper }) {
  const inset = 3;
  const strongCutoff = Math.max(29, paper * 0.15);
  const faintCutoff = Math.max(16, paper * 0.075);
  let strong = 0;
  let faint = 0;
  for (let py = y + inset; py < y + h - inset; py++) {
    for (let px = x + inset; px < x + w - inset; px++) {
      const darkness = paper - page[py * PAGE_WIDTH + px];
      if (darkness >= faintCutoff) faint++;
      if (darkness >= strongCutoff) strong++;
    }
  }
  const area = (w - 2 * inset) * (h - 2 * inset);
  if (strong / area >= 0.1 || faint / area >= 0.19) return 'marked';
  if (strong / area < 0.035 && faint / area < 0.06) return 'empty';
  return 'unclear';
}

export function scanRegister(image, corners, roster, { preview = false } = {}) {
  const width = image?.naturalWidth ?? image?.videoWidth ?? image?.width;
  const height = image?.naturalHeight ?? image?.videoHeight ?? image?.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new TypeError('Load the register image before scanning.');
  }
  if (!Array.isArray(roster)) throw new TypeError('Supply the ordered register roster.');
  if (preview && !globalThis.document) throw new Error('The PNG preview requires a document canvas.');
  const layout = registerLayout(roster.length);
  const studentIds = Array.from(roster, (student) => {
    const id = student && typeof student === 'object' ? student.studentId ?? student.id : student;
    if ((typeof id !== 'string' || id.length === 0) && !Number.isFinite(id)) {
      throw new TypeError('Every roster entry must have a student ID.');
    }
    return id;
  });

  const projection = pageProjection(corners, width, height);
  const { page, sourceWidth, sourceHeight, previewDataUrl } = rectify(image, width, height, projection, preview);
  const results = layout.rows.map(({ boxes }, index) => {
    const located = boxes.map((box) => hasReadableSize(box, projection, sourceWidth, sourceHeight)
      ? locateBox(page, box)
      : null);
    const [present, absent] = located.map((box) => box ? readMark(page, box) : 'unclear');
    let status = null;
    if (present === 'marked' && absent === 'empty') status = 'present';
    if (present === 'empty' && absent === 'marked') status = 'absent';
    return {
      studentId: studentIds[index],
      status,
      flagged: status === null,
      boxes: boxes.map((box, column) => {
        const { x, y, w, h } = located[column] ?? box;
        return { x: x / PAGE_WIDTH, y: y / PAGE_HEIGHT, w: w / PAGE_WIDTH, h: h / PAGE_HEIGHT };
      }),
    };
  });
  if (preview) Object.defineProperty(results, 'previewDataUrl', { value: previewDataUrl });
  return results;
}
