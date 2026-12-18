const statusRanks = new Map([['absent', 2], ['excused', 3], ['present', 4]]);

export function naturalRollCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function compareByRoll(a, b) {
  return naturalRollCompare(a.rollNumber, b.rollNumber) || a.id - b.id;
}

export function sortRoster(roster, mode = 'original', marks = new Map(), flags = new Map()) {
  const sorted = [...roster];
  if (mode === 'roll') return sorted.sort(compareByRoll);
  if (mode === 'name') {
    return sorted.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || compareByRoll(a, b));
  }
  if (mode === 'status') {
    const rank = ({ id }) => flags.has(id) ? 0 : (statusRanks.get(marks.get(id)) ?? 1);
    return sorted.sort((a, b) => rank(a) - rank(b) || compareByRoll(a, b));
  }
  return sorted;
}

export function parseRapidRolls(input, roster, currentMarks = new Map(), flags = new Map(), targetStatus = 'absent') {
  const studentsByRoll = new Map(roster.map(student => [String(student.rollNumber).toLowerCase(), student]));
  const matched = [];
  const duplicates = [];
  const unknown = [];
  const seen = new Set();

  for (const token of input.split(/[,;\s]+/)) {
    if (!token) continue;

    const roll = token.toLowerCase();
    if (seen.has(roll)) {
      duplicates.push(token);
      continue;
    }
    seen.add(roll);

    const student = studentsByRoll.get(roll);
    if (!student) {
      unknown.push(token);
      continue;
    }

    const from = currentMarks.get(student.id) ?? null;
    let warning = null;
    if (flags.has(student.id)) warning = 'flagged';
    else if (from === targetStatus) warning = 'unchanged';
    else if (from === 'excused') warning = 'excused';
    matched.push({ student, from, to: targetStatus, warning });
  }

  return { matched, duplicates, unknown };
}

function cloneSnapshot(snapshot) {
  const { marks, flags, annotations } = structuredClone({
    marks: snapshot.marks,
    flags: snapshot.flags,
    annotations: snapshot.annotations,
  });
  return { ...snapshot, marks, flags, annotations };
}

export function createUndoStack(limit = 20) {
  const history = [];
  return {
    push(snapshot) {
      history.push(cloneSnapshot(snapshot));
      if (history.length > limit) history.shift();
    },
    undo() {
      return history.pop() ?? null;
    },
    canUndo() {
      return history.length > 0;
    },
    peek() {
      return history.length ? cloneSnapshot(history[history.length - 1]) : null;
    },
    clear() {
      history.length = 0;
    },
    size() {
      return history.length;
    },
  };
}

function toMarkMap(marks) {
  return marks instanceof Map ? marks : new Map(marks.map(({ studentId, status }) => [studentId, status]));
}

export function diffPublicationMarks(roster, previousMarks = [], nextMarks = []) {
  const previous = toMarkMap(previousMarks);
  const next = toMarkMap(nextMarks);
  const changes = [];
  for (const { id: studentId, rollNumber, name } of roster) {
    const from = previous.get(studentId) ?? null;
    const to = next.get(studentId) ?? null;
    if (from !== to) changes.push({ studentId, rollNumber, name, from, to });
  }
  return changes;
}

export function buildExceptionSummary(roster, marks) {
  const marksByStudent = toMarkMap(marks);
  const absentStudents = [];
  const excusedStudents = [];
  const unmarkedStudents = [];
  let present = 0;

  for (const student of roster) {
    switch (marksByStudent.get(student.id)) {
      case 'present': present++; break;
      case 'absent': absentStudents.push(student); break;
      case 'excused': excusedStudents.push(student); break;
      default: unmarkedStudents.push(student);
    }
  }

  const absent = absentStudents.length;
  const excused = excusedStudents.length;
  const unmarked = unmarkedStudents.length;
  const counted = present + absent;
  const percent = counted ? Math.round(present * 10000 / counted) / 100 : null;
  return {
    total: roster.length,
    marked: counted + excused,
    unmarked,
    present,
    absent,
    excused,
    counted,
    percent,
    absentStudents,
    excusedStudents,
    unmarkedStudents,
  };
}

export async function resizePhotoIfNeeded(file, { maxBytes = 5 * 1024 * 1024, maxSide = 2400 } = {}) {
  if (file.size <= maxBytes) return file;

  let bitmap;
  let objectUrl;
  let canvas;
  try {
    if (typeof globalThis.createImageBitmap === 'function') {
      bitmap = await globalThis.createImageBitmap(file).catch(() => null);
    }

    let image = bitmap;
    if (!image) {
      image = new Image();
      objectUrl = URL.createObjectURL(file);
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = objectUrl;
      });
    }

    const width = bitmap ? bitmap.width : image.naturalWidth;
    const height = bitmap ? bitmap.height : image.naturalHeight;
    if (!width || !height) throw new Error('The photo has no dimensions.');

    const scale = Math.min(1, maxSide / Math.max(width, height));
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  } catch (cause) {
    throw new Error('The photo could not be read.', { cause });
  } finally {
    bitmap?.close?.();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  for (const quality of [0.9, 0.82, 0.72]) {
    const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!jpeg) throw new Error('The photo could not be encoded as JPEG.');
    if (jpeg.size <= maxBytes) {
      const name = `${(file.name || 'photo').replace(/\.[^.]+$/, '')}.jpg`;
      if (typeof File === 'function') {
        return new File([jpeg], name, { type: 'image/jpeg', lastModified: file.lastModified });
      }
      return Object.defineProperty(jpeg, 'name', { value: name });
    }
  }
  throw new Error(`The photo is still larger than ${maxBytes} bytes after resizing.`);
}
