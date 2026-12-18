import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildExceptionSummary,
  createUndoStack,
  diffPublicationMarks,
  naturalRollCompare,
  parseRapidRolls,
  resizePhotoIfNeeded,
  sortRoster,
} from '../public/teacher-register.mjs';
import {
  clearLocalDraft,
  draftKey,
  loadLocalDraft,
  pruneExpiredDrafts,
  saveLocalDraft,
} from '../public/teacher-draft.mjs';

const roster = [
  { id: 1, rollNumber: '001', name: 'Asha' },
  { id: 2, rollNumber: '2', name: 'Bina' },
  { id: 3, rollNumber: '10', name: 'cara' },
  { id: 4, rollNumber: 'CS01', name: 'Dev' },
];

function makeMemoryIndexedDB() {
  const records = new Map();

  class FakeTransaction {
    constructor() {
      this.pending = 0;
      this.finished = false;
    }

    enqueue(work) {
      this.pending++;
      queueMicrotask(() => {
        try {
          work();
        } finally {
          this.pending--;
          this.finishIfIdle();
        }
      });
    }

    finishIfIdle() {
      if (!this.finished && this.pending === 0) {
        this.finished = true;
        queueMicrotask(() => this.oncomplete?.());
      }
    }

    objectStore() {
      return {
        put: value => this.enqueue(() => records.set(value.key, structuredClone(value))),
        get: key => {
          const request = {};
          this.enqueue(() => {
            request.result = records.has(key) ? structuredClone(records.get(key)) : undefined;
            request.onsuccess?.();
          });
          return request;
        },
        delete: key => this.enqueue(() => records.delete(key)),
        openCursor: () => {
          const request = {};
          const keys = [...records.keys()];
          let index = 0;
          const advance = () => this.enqueue(() => {
            const key = keys[index++];
            request.result = key === undefined ? null : {
              value: structuredClone(records.get(key)),
              delete: () => this.enqueue(() => records.delete(key)),
              continue: advance,
            };
            request.onsuccess?.();
          });
          advance();
          return request;
        },
      };
    }
  }

  const database = {
    createObjectStore() {},
    transaction() {
      const transaction = new FakeTransaction();
      queueMicrotask(() => transaction.finishIfIdle());
      return transaction;
    },
    close() {},
  };

  return {
    records,
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = database;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

test('draftKey formats account and session identifiers', () => {
  assert.equal(draftKey('accountA', 1), 'accountA:1');
});

test('draft helpers gracefully fall back when indexedDB is absent', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  try {
    delete globalThis.indexedDB;
    assert.equal(await saveLocalDraft('accountA', 1, { marks: [] }), false);
    assert.equal(await loadLocalDraft('accountA', 1), null);
    assert.equal(await clearLocalDraft('accountA', 1), undefined);
    assert.equal(await pruneExpiredDrafts(), undefined);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  }
});

test('draft helpers save, load, clear, expire, prune, and isolate accounts', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const indexedDB = makeMemoryIndexedDB();
  globalThis.indexedDB = indexedDB;
  try {
    const payload = { baseVersion: 7, marks: [{ studentId: 1, status: 'present' }], review: true, annotations: { note: 'ok' }, savedAt: 1000 };
    assert.equal(await saveLocalDraft('accountA', 1, payload), true);
    assert.equal(await saveLocalDraft('accountB', 1, { ...payload, baseVersion: 8 }), true);
    assert.deepEqual(await loadLocalDraft('accountA', 1, { now: 2000 }), payload);
    assert.deepEqual(await loadLocalDraft('accountB', 1, { now: 2000 }), { ...payload, baseVersion: 8 });
    assert.equal(indexedDB.records.has('accountA:1'), true);
    assert.equal(indexedDB.records.has('accountB:1'), true);

    assert.equal(await loadLocalDraft('accountA', 1, { now: 1000 + 24 * 60 * 60 * 1000 }), null);
    assert.equal(indexedDB.records.has('accountA:1'), false, 'expired load deletes its record');
    assert.equal(indexedDB.records.has('accountB:1'), true, 'expiration is isolated by account/session key');

    await saveLocalDraft('accountA', 2, { ...payload, savedAt: 100 });
    await saveLocalDraft('accountA', 3, { ...payload, savedAt: 950 });
    await pruneExpiredDrafts({ now: 1000, maxAgeMs: 200 });
    assert.equal(indexedDB.records.has('accountA:2'), false);
    assert.equal(indexedDB.records.has('accountA:3'), true);
    assert.equal(indexedDB.records.has('accountB:1'), true);

    await clearLocalDraft('accountB', 1);
    assert.equal(indexedDB.records.has('accountB:1'), false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  }
});

test('naturalRollCompare and sortRoster support all modes without mutating roster', () => {
  assert.ok(naturalRollCompare('2', '10') < 0);
  assert.ok(naturalRollCompare('CS2', 'cs10') < 0);
  const input = [roster[2], roster[0], roster[3], roster[1]];
  const original = [...input];
  const marks = new Map([[1, 'present'], [2, 'absent'], [3, 'excused']]);
  const flags = new Map([[4, true]]);

  assert.deepEqual(sortRoster(input, 'original', marks, flags), original);
  assert.deepEqual(sortRoster(input, 'roll', marks, flags).map(s => s.rollNumber), ['001', '2', '10', 'CS01']);
  assert.deepEqual(sortRoster(input, 'name', marks, flags).map(s => s.name), ['Asha', 'Bina', 'cara', 'Dev']);
  assert.deepEqual(sortRoster(input, 'status', marks, flags).map(s => s.id), [4, 2, 3, 1]);
  assert.deepEqual(input, original, 'sorting never changes the input array');
});

test('parseRapidRolls handles separators, exact roll matching, duplicates, unknowns, and warnings', () => {
  const students = [
    { id: 1, rollNumber: '1', name: 'One' },
    { id: 2, rollNumber: '001', name: 'Zero One' },
    { id: 3, rollNumber: 'CS01', name: 'Computer Science' },
    { id: 4, rollNumber: '4', name: 'Four' },
    { id: 5, rollNumber: '5', name: 'Five' },
  ];
  const current = new Map([[1, 'present'], [3, 'present'], [4, 'absent'], [5, 'excused']]);
  const flags = new Map([[3, { reason: 'review' }]]);
  const result = parseRapidRolls('1, 001\ncs01; 4 5 1 unknown', students, current, flags, 'absent');

  assert.deepEqual(result.matched.map(item => item.student.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(result.matched.map(item => item.warning), [null, null, 'flagged', 'unchanged', 'excused']);
  assert.deepEqual(result.matched.map(item => [item.from, item.to]), [
    ['present', 'absent'], [null, 'absent'], ['present', 'absent'], ['absent', 'absent'], ['excused', 'absent'],
  ]);
  assert.deepEqual(result.duplicates, ['1']);
  assert.deepEqual(result.unknown, ['unknown']);
});

test('undo stack supports push, peek, undo, clear, size, cloned snapshots, and the 20 step limit', () => {
  const stack = createUndoStack();
  const snapshot = { marks: new Map([[1, 'present']]), flags: new Map([[2, true]]), annotations: { 1: ['note'] }, label: 'before' };
  stack.push(snapshot);
  snapshot.marks.set(1, 'absent');
  snapshot.flags.clear();
  snapshot.annotations[1].push('later');
  assert.equal(stack.size(), 1);
  assert.equal(stack.canUndo(), true);
  assert.deepEqual(stack.peek().marks, new Map([[1, 'present']]));
  assert.deepEqual(stack.peek().flags, new Map([[2, true]]));
  assert.deepEqual(stack.peek().annotations, { 1: ['note'] });
  const peeked = stack.peek();
  peeked.marks.set(1, 'excused');
  assert.equal(stack.peek().marks.get(1), 'present', 'peek returns a separate deep clone');
  assert.equal(stack.undo().label, 'before');
  assert.equal(stack.undo(), null);
  assert.equal(stack.canUndo(), false);

  for (let i = 0; i < 22; i++) stack.push({ marks: new Map(), flags: new Map(), annotations: {}, label: i });
  assert.equal(stack.size(), 20);
  assert.equal(stack.peek().label, 21);
  assert.equal(stack.undo().label, 21);
  stack.clear();
  assert.equal(stack.size(), 0);
  assert.equal(stack.peek(), null);
});

test('diffPublicationMarks diffs array and Map inputs accurately', () => {
  const previousArray = [{ studentId: 1, status: 'present' }, { studentId: 2, status: 'absent' }];
  const nextMap = new Map([[1, 'absent'], [3, 'present']]);
  assert.deepEqual(diffPublicationMarks(roster.slice(0, 3), previousArray, nextMap), [
    { studentId: 1, rollNumber: '001', name: 'Asha', from: 'present', to: 'absent' },
    { studentId: 2, rollNumber: '2', name: 'Bina', from: 'absent', to: null },
    { studentId: 3, rollNumber: '10', name: 'cara', from: null, to: 'present' },
  ]);
  assert.deepEqual(diffPublicationMarks(roster.slice(0, 1), new Map([[1, 'present']]), new Map([[1, 'present']])), []);
});

test('buildExceptionSummary counts marks and returns exception student lists', () => {
  const result = buildExceptionSummary(roster, new Map([[1, 'present'], [2, 'absent'], [3, 'excused']]));
  assert.deepEqual({
    total: result.total, marked: result.marked, unmarked: result.unmarked, present: result.present,
    absent: result.absent, excused: result.excused, counted: result.counted, percent: result.percent,
  }, { total: 4, marked: 3, unmarked: 1, present: 1, absent: 1, excused: 1, counted: 2, percent: 50 });
  assert.deepEqual(result.absentStudents, [roster[1]]);
  assert.deepEqual(result.excusedStudents, [roster[2]]);
  assert.deepEqual(result.unmarkedStudents, [roster[3]]);
  const noCounted = buildExceptionSummary(roster.slice(0, 2), new Map([[1, 'excused']]));
  assert.equal(noCounted.percent, null);
});

test('resizePhotoIfNeeded returns small files unchanged and resizes oversized files', async () => {
  const file = { size: 10, name: 'photo.png', lastModified: 123 };
  assert.equal(await resizePhotoIfNeeded(file, { maxBytes: 10 }), file);

  const original = {
    createImageBitmap: Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    File: Object.getOwnPropertyDescriptor(globalThis, 'File'),
  };
  const dimensions = [];
  globalThis.createImageBitmap = async () => ({ width: 4000, height: 2000, close() {} });
  globalThis.document = {
    createElement: () => {
      const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: callback => callback({ size: 50, type: 'image/jpeg' }) };
      dimensions.push(canvas);
      return canvas;
    },
  };
  try {
    const resized = await resizePhotoIfNeeded({ size: 100, name: 'photo.png', lastModified: 456 }, { maxBytes: 60, maxSide: 1000 });
    assert.equal(dimensions[0].width, 1000);
    assert.equal(dimensions[0].height, 500);
    assert.equal(resized.name, 'photo.jpg');
    assert.equal(resized.type, 'image/jpeg');
    assert.equal(resized.lastModified, 456);
  } finally {
    for (const key of Object.keys(original)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else delete globalThis[key];
    }
  }
});
