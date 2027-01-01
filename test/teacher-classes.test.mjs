import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  subjectMatrixCsv, studentSummaryCsv, shortageListCsv, sessionRegisterCsv,
  filterAttentionStudents, renderMyClasses,
} from '../public/teacher-classes.mjs';

const stamp = '2026-12-12T12:00:00.000Z';
const privateNote = 'PRIVATE teacher discussion';
const privatePhoto = 'https://private.invalid/student-photo.jpg';
const exporters = { subjectMatrixCsv, studentSummaryCsv, shortageListCsv, sessionRegisterCsv };

function student(overrides = {}) {
  return { studentId: 1, rollNumber: '001', name: 'Asha', attended: 2, held: 3, absent: 1,
    excused: 1, percent: 66.67, consecutiveAbsences: 2, belowMinimum: true, belowCutoff: true,
    neededForMinimum: 1, neededForCutoff: 4, recentMarks: ['absent', 'absent', 'present'],
    followUp: { status: 'needs_discussion', note: privateNote, reminderDate: '2026-12-15' },
    photo: privatePhoto, photoUrl: privatePhoto, teacherNote: privateNote, ...overrides };
}

function fixture(overrides = {}) {
  const students = [student(), student({ studentId: 2, rollNumber: '002', name: 'Bina',
    attended: 0, held: 0, absent: 0, excused: 0, percent: null, consecutiveAbsences: 0,
    belowMinimum: false, belowCutoff: false, neededForMinimum: null, neededForCutoff: null,
    recentMarks: [], followUp: null })];
  const sessions = [
    { id: 's1', date: '2026-12-01', period: 1, marks: { 1: 'present' } },
    { id: 's2', date: '2026-12-02', period: 2, marks: [{ studentId: '1', status: 'absent' }] },
    { id: 's3', date: '2026-12-03', period: 3, marks: { 1: { mark: 'excused' } } },
  ];
  return { assignment: { id: 'class/1', subject: 'Maths', sectionName: 'Section A' },
    cutoff: 85, minimumAttendance: 75, students, sessions,
    // Session register accepts the same fixture through its documented session/roster fields.
    session: sessions[0], roster: students, teacherNote: privateNote, photos: [privatePhoto],
    summary: { scheduledCount: 4, publishedCount: 3, pendingCount: 1, cancelledCount: 0,
      percent: 66.67, belowCutoffCount: 1, belowMinimumCount: 1 }, ...overrides };
}

// Parse quoted CSV, including doubled quotes, embedded commas, and multiline fields.
function parseCsv(value) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') {
      if (quoted && value[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { row.push(cell); cell = ''; }
    else if (char === '\r' && value[i + 1] === '\n' && !quoted) {
      row.push(cell); rows.push(row); row = []; cell = ''; i++;
    } else cell += char;
  }
  assert.equal(quoted, false, 'CSV quotes must be balanced');
  assert.deepEqual(row, [], 'CSV must end in CRLF');
  assert.equal(cell, '');
  return rows;
}

function dataRows(value) {
  const rows = parseCsv(value);
  const header = rows.findIndex(row => row[0] === 'Roll');
  assert.ok(header >= 0, 'CSV contains its column headings');
  return { header: rows[header], rows: rows.slice(header + 1), metadata: rows.slice(0, header) };
}

for (const [name, exporter] of Object.entries(exporters)) {
  test(`${name}: preserves zero-prefixed rolls, metadata and private-data boundaries`, () => {
    const input = fixture();
    const before = structuredClone(input);
    const value = exporter(input, { generatedAt: stamp });
    const { rows, metadata } = dataRows(value);
    assert.equal(rows[0][0], "'001");
    assert.ok(metadata.some(row => row[0] === 'Subject' && row[1] === 'Maths'));
    assert.ok(metadata.some(row => row[0] === 'Generated at' && row[1] === stamp));
    assert.ok(metadata.some(row => row[0] === 'Cutoff' && row[1] === '85'));
    assert.ok(metadata.some(row => row[0] === 'Minimum attendance' && row[1] === '75'));
    assert.ok(!value.includes(privateNote));
    assert.ok(!value.includes(privatePhoto));
    assert.deepEqual(input, before, 'export is read-only');
  });

  test(`${name}: neutralizes formulas in names, rolls and metadata and escapes CSV text`, () => {
    const attacks = ['=1+1', '+cmd', '-1', '@SUM', '\ttext', '\rtext', '\ntext',
      '  =SUM(1,2)', ' \t+cmd', '\u00a0@SUM(1)'];
    for (const attack of attacks) {
      const unsafe = student({ rollNumber: attack, name: attack });
      const input = fixture({ students: [unsafe], roster: [unsafe],
        assignment: { subject: attack, sectionName: attack } });
      const { rows, metadata } = dataRows(exporter(input, { generatedAt: attack }));
      assert.deepEqual(rows[0].slice(0, 2), ["'" + attack, "'" + attack]);
      for (const label of ['Subject', 'Section', 'Generated at']) {
        assert.equal(metadata.find(row => row[0] === label)[1], "'" + attack);
      }
    }
    const text = 'Asha, "Ace"\nSecond line';
    const input = fixture({ students: [student({ name: text })], roster: [student({ name: text })] });
    assert.equal(dataRows(exporter(input)).rows[0][1], text);
    const plainRoll = student({ rollNumber: '101' });
    assert.equal(dataRows(exporter(fixture({ students: [plainRoll], roster: [plainRoll] }))).rows[0][0], '101');
  });

  test(`${name}: supports empty collections and omitted optional fields`, () => {
    const { rows } = dataRows(exporter({}));
    assert.deepEqual(rows, []);
    assert.ok(!exporter({}).includes('undefined'));
    assert.deepEqual(dataRows(exporter(fixture({ students: [], roster: [], sessions: [] }))).rows, []);
  });
}

test('subjectMatrixCsv: matches array/object marks to student IDs and exports accurate totals', () => {
  const { header, rows } = dataRows(subjectMatrixCsv(fixture()));
  assert.deepEqual(header, ['Roll', 'Student', '2026-12-01 P1', '2026-12-02 P2', '2026-12-03 P3',
    'Present', 'Counted', 'Excused', 'Attendance %']);
  assert.deepEqual(rows[0], ["'001", 'Asha', 'P', 'A', 'E', '2', '3', '1', '66.67']);
  assert.deepEqual(rows[1].slice(2, 8), ['—', '—', '—', '0', '0', '0']);
});

test('studentSummaryCsv: exports accurate counts, recovery guidance and combined attention status', () => {
  const { rows } = dataRows(studentSummaryCsv(fixture()));
  assert.deepEqual(rows[0], ["'001", 'Asha', '2', '3', '1', '1', '66.67', '2',
    'Below minimum; Below cutoff; Consecutive absences', '1', '4']);
  assert.equal(rows[1][8], 'OK');
});

test('shortageListCsv: includes each attention reason once and excludes healthy/no-record students', () => {
  const students = [
    student(),
    student({ studentId: 2, name: 'Cutoff only', belowMinimum: false, consecutiveAbsences: 0 }),
    student({ studentId: 3, name: 'Minimum only', belowCutoff: false, consecutiveAbsences: 0 }),
    student({ studentId: 4, name: 'Consecutive only', belowCutoff: false, belowMinimum: false }),
    student({ studentId: 5, name: 'Healthy', belowMinimum: false, belowCutoff: false, consecutiveAbsences: 1 }),
    fixture().students[1],
  ];
  const { rows } = dataRows(shortageListCsv(fixture({ students })));
  assert.deepEqual(rows.map(row => row[1]), ['Asha', 'Cutoff only', 'Minimum only', 'Consecutive only']);
  assert.deepEqual(rows[0].slice(2, 8), ['2', '3', '1', '1', '66.67', '2']);
});

for (const [name, exporter] of Object.entries({ subjectMatrixCsv, studentSummaryCsv, shortageListCsv })) {
  test(`${name}: uses an em dash for an unavailable percentage when zero classes are held`, () => {
    const empty = student({ attended: 0, held: 0, absent: 0, excused: 0, percent: null,
      // A consecutive-absence flag also exercises this row in the shortage export.
      consecutiveAbsences: 2 });
    const { header, rows } = dataRows(exporter(fixture({ students: [empty] })));
    assert.equal(rows[0][header.indexOf('Attendance %')], '—');
  });

  test(`${name}: preserves numeric zero percentages and zero recovery counts`, () => {
    const absent = student({ attended: 0, held: 3, absent: 3, percent: 0,
      neededForMinimum: 0, neededForCutoff: 0 });
    const { header, rows } = dataRows(exporter(fixture({ students: [absent] })));
    assert.equal(rows[0][header.indexOf('Attendance %')], '0');
    if (header.includes('Classes to reach 75%')) assert.deepEqual(rows[0].slice(-2), ['0', '0']);
  });
}

test('sessionRegisterCsv: handles roster/ID fallbacks and missing or unknown marks', () => {
  const roster = ['present', 'A', 'excused', 'pending', null].map((mark, i) => ({ id: i + 1, rollNumber: String(i + 1), name: `Student ${i + 1}` }));
  const session = { date: '2026-12-02', period: 2, roster,
    marks: { 1: { status: 'present' }, 2: 'A', 3: { mark: 'excused' }, 4: 'pending' } };
  for (const input of [session, { session, students: roster }, { session, roster }]) {
    const { rows, metadata } = dataRows(sessionRegisterCsv(input));
    assert.deepEqual(rows.map(row => row[2]), ['P', 'A', 'E', '—', '—']);
    assert.ok(metadata.some(row => row[0] === 'Date' && row[1] === '2026-12-02'));
    assert.ok(metadata.some(row => row[0] === 'Period' && row[1] === '2'));
  }
});

test('sessionRegisterCsv: inherited property names are unknown marks, not status labels', () => {
  const statuses = ['constructor', 'toString', '__proto__'];
  const roster = statuses.map((status, i) => ({ studentId: i + 1, rollNumber: String(i + 1), name: status }));
  const marks = Object.fromEntries(statuses.map((status, i) => [i + 1, status]));
  const { rows } = dataRows(sessionRegisterCsv({ session: { marks }, roster }));
  assert.deepEqual(rows.map(row => row[2]), ['—', '—', '—']);
});

test('sessionRegisterCsv: a null mark entry does not crash the entire export', () => {
  const { rows } = dataRows(sessionRegisterCsv({
    session: { marks: [null, { studentId: 1, status: 'present' }] }, roster: [student()],
  }));
  assert.equal(rows[0][2], 'P');
});

const attentionStudents = [
  { studentId: 'healthy', held: 5, attended: 5, consecutiveAbsences: 1 },
  { studentId: 'cutoff', held: 5, attended: 4, belowCutoff: true },
  { studentId: 'minimum', held: 5, attended: 3, belowMinimum: true },
  { studentId: 'two', held: 5, absent: 2, consecutiveAbsences: 2 },
  { studentId: 'three', held: 5, absent: 3, consecutiveAbsences: 3 },
  { studentId: 'recent', held: 5, recentMarks: ['A', { status: 'absent' }, { mark: 'absent' }, 'P', 'E'] },
  { studentId: 'outside-five', held: 6, recentMarks: ['A', 'P', 'A', 'P', 'P', 'A'] },
  { studentId: 'excused-only', held: 0, attended: 0, absent: 0, excused: 1 },
  { studentId: 'empty', held: 0, attended: 0, absent: 0, excused: 0 },
  { studentId: 'unset' },
];
const expectedFilters = {
  all: attentionStudents.map(s => s.studentId), below_cutoff: ['cutoff'], below_minimum: ['minimum'],
  consecutive_2: ['two', 'three'], recent_3_of_5: ['recent'], no_records: ['empty', 'unset'],
};
for (const [filter, expected] of Object.entries(expectedFilters)) {
  test(`filterAttentionStudents: ${filter}`, () => {
    const before = structuredClone(attentionStudents);
    assert.deepEqual(filterAttentionStudents(attentionStudents, filter).map(s => s.studentId), expected);
    assert.deepEqual(attentionStudents, before);
    assert.deepEqual(filterAttentionStudents(undefined, filter), []);
    assert.deepEqual(filterAttentionStudents(null, filter), []);
  });
}
test('filterAttentionStudents: unknown and omitted filters default to all', () => {
  assert.deepEqual(filterAttentionStudents(attentionStudents), attentionStudents);
  assert.deepEqual(filterAttentionStudents(attentionStudents, 'unknown'), attentionStudents);
});

function createDomMock() {
  class Element {
    constructor(tag, attrs = {}, children = []) {
      this.tag = tag; this.attrs = {}; this.children = []; this.listeners = new Map();
      this.value = '';
      assert.ok(!['script', 'img', 'iframe'].includes(tag), 'untrusted text must not become markup');
      for (const [key, value] of Object.entries(attrs)) {
        assert.ok(!['innerHTML', 'outerHTML', 'style'].includes(key), 'CSP-safe element attributes');
        if (/^on/i.test(key)) {
          assert.equal(typeof value, 'function', 'listeners must be functions');
          this.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value != null && value !== false) { this.attrs[key] = value; this[key] = value; }
      }
      this.append(...children);
      if (!Object.hasOwn(attrs, 'value')) {
        if (tag === 'select') this.value = this.children[0]?.value ?? '';
        if (tag === 'textarea') this.value = this.textContent;
      }
    }
    append(...items) { this.children.push(...items.flat(Infinity).filter(x => x != null && x !== false).map(x => x instanceof Element ? x : String(x))); }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    get childNodes() { return this.children; }
    click() { this.clicked = true; return this.trigger('click'); }
    remove() { this.removed = true; }
    get textContent() { return this.children.map(x => x instanceof Element ? x.textContent : x).join(''); }
    set textContent(value) { this.children = [String(value)]; }
    addEventListener(type, handler) { this.listeners.set(type, handler); }
    async trigger(type, event = {}) { return this.listeners.get(type)?.({ preventDefault() {}, target: this, currentTarget: this, ...event }); }
    findAll(predicate) { return this.children.flatMap(x => x instanceof Element ? [...(predicate(x) ? [x] : []), ...x.findAll(predicate)] : []); }
  }
  return (tag, attrs = {}, ...children) => new Element(tag, attrs, children);
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const byTag = (root, tag) => root.findAll(el => el.tag === tag);
const button = (root, label) => {
  const found = root.findAll(el => el.tag === 'button' && el.textContent === label)[0];
  assert.ok(found, `button ${label} exists`); return found;
};

function uiHarness(apiOverride, report = fixture()) {
  const h = createDomMock(), container = h('main'), calls = [], notices = [], opened = [];
  const overview = { classes: [{ assignmentId: 'class/1', subject: 'Maths', sectionName: 'Section A',
    studentCount: 2, publishedCount: 3, pendingCount: 1, percent: 66.67,
    belowCutoffCount: 1, belowMinimumCount: 1 }] };
  const api = async (path, options) => {
    calls.push({ path, options });
    if (apiOverride) return apiOverride(path, options);
    if (options?.method === 'PUT') return { saved: true };
    return path.startsWith('/api/teacher/classes/class%2F1') ? report : overview;
  };
  renderMyClasses({ container, h, api, notify: (...args) => notices.push(args), openSession: id => opened.push(id) });
  return { container, calls, notices, opened, report, overview };
}

test('renderMyClasses: renders overview, validates/applies/clears date range and encodes class IDs', async () => {
  const ui = uiHarness(); await settle();
  assert.match(ui.container.textContent, /My classes.*Maths \/ Section A/);
  assert.ok(ui.container.textContent.includes('66.67%'));
  assert.deepEqual(byTag(ui.container, 'tbody')[0].children[0].children.slice(1, 7).map(x => x.textContent),
    ['2', '3', '1', '66.67%', '1', '1']);
  let [from, to] = byTag(ui.container, 'input');
  from.value = '2026-12-12'; to.value = '2026-12-01';
  await byTag(ui.container, 'form')[0].trigger('submit'); await settle();
  assert.equal(ui.calls.length, 1);
  assert.deepEqual(ui.notices.at(-1), ['From must be on or before To.', 'error']);
  from.value = '2026-12-01'; to.value = '2026-12-12';
  await byTag(ui.container, 'form')[0].trigger('submit'); await settle();
  assert.equal(ui.calls.at(-1).path, '/api/teacher/classes?from=2026-12-01&to=2026-12-12');
  [from, to] = byTag(ui.container, 'input');
  assert.equal(from.value, '2026-12-01'); assert.equal(to.value, '2026-12-12');
  await button(ui.container, 'Open').trigger('click'); await settle();
  assert.equal(ui.calls.at(-1).path, '/api/teacher/classes/class%2F1?from=2026-12-01&to=2026-12-12');
  await button(ui.container, 'Back to classes').trigger('click'); await settle();
  await button(ui.container, 'Clear').trigger('click'); await settle();
  assert.equal(ui.calls.at(-1).path, '/api/teacher/classes');
  assert.deepEqual(byTag(ui.container, 'input').map(x => x.value), ['', '']);
});

test('renderMyClasses: switches report tabs, renders matrix/list and opens sessions', async () => {
  const ui = uiHarness(); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  assert.equal(button(ui.container, 'Students & shortages').attrs['aria-pressed'], 'true');
  assert.match(ui.container.textContent, /Asha.*2\/3.*66\.67%/);
  assert.match(ui.container.textContent, /Bina.*0\/0.*—/);
  const search = byTag(ui.container, 'input').find(x => x.type === 'search');
  search.value = '  001  '; await search.trigger('input');
  assert.ok(ui.container.textContent.includes('Asha')); assert.ok(!ui.container.textContent.includes('Bina'));
  search.value = ''; await search.trigger('input');
  const filter = byTag(ui.container, 'select').find(x => x.attrs['aria-label'] === 'Filter students');
  filter.value = 'no_records'; await filter.trigger('change');
  assert.ok(!ui.container.textContent.includes('Asha')); assert.ok(ui.container.textContent.includes('Bina'));
  await button(ui.container, 'Semester register').trigger('click');
  assert.equal(button(ui.container, 'Semester register').attrs['aria-pressed'], 'true');
  assert.ok(ui.container.findAll(x => x.attrs['aria-label'] === 'Semester attendance register').length);
  assert.deepEqual(byTag(ui.container, 'tbody')[0].children[0].children.map(x => x.textContent),
    ['001', 'Asha', 'P', 'A', 'E', '2/3', '66.67%']);
  await button(ui.container, '2026-12-01 · P1').trigger('click'); assert.deepEqual(ui.opened, ['s1']);
  await button(ui.container, 'Show student list').trigger('click');
  assert.equal(byTag(ui.container, 'details').length, 2);
  await button(ui.container, '2026-12-02 · P2').trigger('click'); assert.deepEqual(ui.opened, ['s1', 's2']);
  await button(ui.container, 'Show matrix').trigger('click');
  assert.equal(byTag(ui.container, 'table').length, 1);
  await button(ui.container, 'Exports').trigger('click');
  assert.equal(button(ui.container, 'Exports').attrs['aria-pressed'], 'true');
  for (const label of ['Semester matrix CSV', 'Student summary CSV', 'Shortage list CSV', 'Print-friendly register']) button(ui.container, label);
  await button(ui.container, 'Students & shortages').trigger('click');
  assert.match(ui.container.textContent, /2 students/);
});

test('renderMyClasses: saves and clears a teacher follow-up with the expected PUT payload', async () => {
  const ui = uiHarness(); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  let detail = byTag(ui.container, 'details')[0];
  const status = byTag(detail, 'select')[0], note = byTag(detail, 'textarea')[0], reminder = byTag(detail, 'input')[0];
  assert.equal(status.value, 'needs_discussion'); assert.equal(note.value, privateNote);
  assert.equal(reminder.value, '2026-12-15');
  status.value = 'spoke'; note.value = 'Discussed attendance <script>literal</script>'; reminder.value = '2026-12-20';
  await byTag(detail, 'form')[0].trigger('submit'); await settle();
  const payload = { assignmentId: 'class/1', studentId: 1, status: 'spoke', note: note.value, reminderDate: '2026-12-20' };
  assert.deepEqual(ui.calls.at(-1), { path: '/api/teacher/followups', options: { method: 'PUT', body: payload } });
  assert.deepEqual(ui.report.students[0].followUp, payload);
  assert.deepEqual(ui.notices.at(-1), ['Follow-up saved.']);
  await button(ui.container, 'Semester register').trigger('click');
  await button(ui.container, 'Students & shortages').trigger('click');
  detail = byTag(ui.container, 'details')[0];
  assert.equal(byTag(detail, 'textarea')[0].value, payload.note);
  await button(detail, 'Clear').trigger('click'); await settle();
  assert.deepEqual(ui.calls.at(-1).options, { method: 'PUT', body: {
    assignmentId: 'class/1', studentId: 1, status: null, note: '', reminderDate: null,
  } });
  assert.equal(byTag(detail, 'select')[0].value, '');
  assert.equal(byTag(detail, 'textarea')[0].value, ''); assert.equal(byTag(detail, 'input')[0].value, '');
  assert.deepEqual(ui.notices.at(-1), ['Follow-up cleared.']);
});

test('renderMyClasses: due follow-ups can be found and cleared without writing on filter change', async () => {
  const ui = uiHarness(); await settle();
  ui.report.students[0].followUp.reminderDate = '2000-01-01';
  ui.report.students[1].followUp = { status: 'completed', reminderDate: '2000-01-01' };
  await button(ui.container, 'Open').trigger('click'); await settle();
  const filter = byTag(ui.container, 'select').find(x => x.attrs['aria-label'] === 'Filter students');
  filter.value = 'followups_due';
  await filter.trigger('change');
  assert.match(ui.container.textContent, /Asha.*Overdue/);
  assert.doesNotMatch(ui.container.textContent, /Bina/);
  assert.ok(!ui.calls.some(call => call.options?.method === 'PUT'));
  await button(ui.container, 'Clear').trigger('click'); await settle();
  assert.match(ui.container.textContent, /No students match/);
});

test('renderMyClasses: reports failed saves without changing the saved follow-up', async () => {
  const report = fixture(), before = structuredClone(report.students[0].followUp);
  const ui = uiHarness((path, options) => {
    if (options?.method === 'PUT') throw new Error('Save rejected');
    if (path.includes('class%2F1')) return report;
    return { classes: [{ assignmentId: 'class/1' }] };
  }, report); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  const detail = byTag(ui.container, 'details')[0];
  byTag(detail, 'textarea')[0].value = 'Unsaved change';
  await byTag(detail, 'form')[0].trigger('submit'); await settle();
  assert.deepEqual(ui.notices.at(-1), ['Save rejected', 'error']);
  assert.deepEqual(report.students[0].followUp, before);
});

test('renderMyClasses: download buttons export BOM-prefixed CSV without private notes or photos', async t => {
  const downloads = [], blobs = [], revoked = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {
    append: link => downloads.push(link),
  } } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor);
    else delete globalThis.document;
  });
  t.mock.method(URL, 'createObjectURL', blob => { blobs.push(blob); return `blob:export-${blobs.length}`; });
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  t.mock.method(globalThis, 'setTimeout', callback => { callback(); return 0; });
  const ui = uiHarness(); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  await button(ui.container, 'Exports').trigger('click');
  const labels = ['Semester matrix CSV', 'Student summary CSV', 'Shortage list CSV'];
  for (const label of labels) await button(ui.container, label).trigger('click');
  assert.deepEqual(downloads.map(x => x.download), ['semester-matrix.csv', 'student-summary.csv', 'shortage-list.csv']);
  assert.deepEqual(revoked, ['blob:export-1', 'blob:export-2', 'blob:export-3']);
  for (const [index, blob] of blobs.entries()) {
    assert.equal(blob.type, 'text/csv;charset=utf-8');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
    const content = await blob.text();
    assert.equal(dataRows(content).rows[0][0], "'001");
    assert.ok(!content.includes(privateNote)); assert.ok(!content.includes(privatePhoto));
    assert.equal(downloads[index].clicked, true); assert.equal(downloads[index].removed, true);
  }
});

test('renderMyClasses: printing temporarily shows a register and restores exports even on failure', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let printed = 0, throwOnPrint = false;
  const ui = uiHarness(); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  await button(ui.container, 'Exports').trigger('click');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { print() {
    printed++;
    assert.equal(byTag(ui.container, 'table').length, 1);
    assert.ok(ui.container.textContent.includes('Asha'));
    assert.ok(!ui.container.textContent.includes(privateNote));
    if (throwOnPrint) throw new Error('Printer unavailable');
  } } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else delete globalThis.window;
  });
  const original = [...ui.container.childNodes];
  await button(ui.container, 'Print-friendly register').trigger('click');
  assert.deepEqual(ui.container.childNodes, original);
  throwOnPrint = true;
  await assert.rejects(button(ui.container, 'Print-friendly register').trigger('click'), /Printer unavailable/);
  assert.deepEqual(ui.container.childNodes, original); assert.equal(printed, 2);
});

test('renderMyClasses: renders empty/null collections and unavailable overview percentages', async () => {
  const ui = uiHarness(() => ({ classes: null })); await settle();
  assert.match(ui.container.textContent, /No classes found/);
  const report = fixture({ students: null, sessions: null, summary: null });
  const empty = uiHarness(path => path.includes('class%2F1') ? report : { classes: [{ assignmentId: 'class/1', percent: null }] });
  await settle(); assert.ok(empty.container.textContent.includes('—'));
  await button(empty.container, 'Open').trigger('click'); await settle();
  assert.match(empty.container.textContent, /0 students.*No students match/);
  await button(empty.container, 'Semester register').trigger('click');
  assert.equal(byTag(empty.container, 'tbody')[0].children.length, 0);
});

test('renderMyClasses: overview and report failures offer working retries', async () => {
  let failOverview = true, failReport = true;
  const ui = uiHarness(path => {
    if (!path.includes('class%2F1')) {
      if (failOverview) { failOverview = false; throw new Error('Overview unavailable'); }
      return { classes: [{ assignmentId: 'class/1' }] };
    }
    if (failReport) { failReport = false; throw new Error('Report unavailable'); }
    return fixture();
  }); await settle();
  assert.match(ui.container.textContent, /Could not load classes/);
  await button(ui.container, 'Retry').trigger('click'); await settle();
  await button(ui.container, 'Open').trigger('click'); await settle();
  assert.match(ui.container.textContent, /Could not load class/);
  await button(ui.container, 'Retry').trigger('click'); await settle();
  assert.ok(ui.container.textContent.includes('Asha'));
  assert.deepEqual(ui.notices, [['Overview unavailable', 'error'], ['Report unavailable', 'error']]);
});

test('renderMyClasses: ignores stale overview responses when date requests finish out of order', async () => {
  const pending = [];
  const ui = uiHarness(() => new Promise(resolve => pending.push(resolve)));
  pending.shift()({ classes: [] }); await settle();
  const form = byTag(ui.container, 'form')[0], [from] = byTag(ui.container, 'input');
  from.value = '2026-12-01'; await form.trigger('submit');
  from.value = '2026-12-02'; await form.trigger('submit');
  pending[1]({ classes: [{ subject: 'Newest response' }] }); await settle();
  pending[0]({ classes: [{ subject: 'Stale response' }] }); await settle();
  assert.ok(ui.container.textContent.includes('Newest response'));
  assert.ok(!ui.container.textContent.includes('Stale response'));
});

test('renderMyClasses: treats malicious server labels and teacher notes as literal text', async () => {
  const attack = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const report = fixture({ assignment: { id: 'class/1', subject: attack, sectionName: attack },
    students: [student({ name: attack, rollNumber: attack, followUp: { note: attack } })] });
  const ui = uiHarness(path => path.includes('class%2F1') ? report : { classes: [{ assignmentId: 'class/1', subject: attack, sectionName: attack }] });
  await settle(); assert.ok(ui.container.textContent.includes(attack));
  await button(ui.container, 'Open').trigger('click'); await settle();
  assert.ok(ui.container.textContent.includes(attack));
  assert.equal(byTag(ui.container, 'textarea')[0].value, attack);
  await button(ui.container, 'Semester register').trigger('click');
  assert.ok(ui.container.textContent.includes(attack));
});

test('teacher-classes source: avoids HTML sinks, dynamic code and inline style/event attributes', async () => {
  const source = await readFile(new URL('../public/teacher-classes.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|document\.write\s*\(/);
  assert.doesNotMatch(source, /\beval\s*\(|new\s+Function\s*\(/);
  assert.doesNotMatch(source, /\bstyle\s*=\s*["']|\bstyle\s*:/);
  assert.doesNotMatch(source, /setAttribute\s*\(\s*['"]on\w+['"]|\bon\w+\s*=\s*["']/i);
});
