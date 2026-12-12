import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attendanceCalendar, attendanceComparison, attendanceReport, studentInbox, studentRecordSearch, studentSemesterTools,
} from '../public/student-tools.mjs';
import { attendanceTimeline, dayNumber, semesterFor } from '../public/student-chart.mjs';

test('inbox reports published threshold crossings once and keeps historical alerts after an excuse', () => {
  const at = index => `2026-09-${String(index).padStart(2, '0')}T12:00:00.000Z`;
  const mark = (sessionId, status, version = 2, publishedAt = at(sessionId)) => ({
    sessionId, date: `2026-09-0${sessionId}`, period: 1, subject: 'Maths', status,
    action: 'publish', version, publishedAt,
  });
  const revisions = [mark(1, 'present'), mark(2, 'present'), mark(3, 'absent'), mark(3, 'absent', 3, at(4))];
  const messages = studentInbox({ revisions, today: dayNumber('2026-09-05'), cutoff: 85,
    excuses: [{ firstDate: '2026-09-03', lastDate: '2026-09-03', reason: 'Approved', createdAt: at(5) }],
    requests: [{ sessionId: 3, subject: 'Maths', state: 'declined', decisionReason: 'Reviewed', decidedAt: at(4) }],
  });
  assert.deepEqual(messages.map(item => item.title), ['Excused absence recorded', 'Correction declined', 'Attendance alert']);
  assert.match(messages[2].detail, /66\.67%.*85%.*75%/);
  assert.equal(messages[2].record.sessionId, 3);
});

test('month comparison measures counted marks in each month independently', () => {
  const records = [
    { subject: 'Maths', date: '2026-08-01', status: 'present' },
    { subject: 'Maths', date: '2026-08-02', status: 'excused' },
    { subject: 'MATHS', date: '2026-09-01', status: 'absent' },
    { subject: 'Maths', date: '2026-09-02', status: 'pending' },
  ];
  assert.deepEqual(attendanceComparison(records, ['Maths'], '2026-08', '2026-09'), [
    { subject: 'Maths', first: { attended: 1, held: 1 }, second: { attended: 0, held: 1 } },
  ]);
});

test('student downloads handle untrusted spreadsheet labels and calendar text', () => {
  const stamp = '2026-09-05T00:00:00.000Z';
  const count = { attended: 1, held: 2 };
  const csv = attendanceReport({ generatedAt: stamp, semester: { label: 'Jul–Dec 2026' },
    timeline: { overall: count, subjects: [{ subject: '=1+1', ...count }] } });
  assert.match(csv, /"'=1\+1","1","2","50%"/);
  const ics = attendanceCalendar([
    { sessionId: 3, subject: 'Maths, Lab; ' + 'Á'.repeat(50), date: '2026-09-05', period: 2 },
  ], ['2026-09-06', '2026-09-06'], stamp, 'cce-1');
  assert.ok(ics.includes('UID:cce-1-class-3@cce-attendance'));
  assert.ok(ics.includes('SUMMARY:Maths\\, Lab\\; '));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20260906'));
  assert.equal(ics.match(/SUMMARY:College holiday/g).length, 1);
  assert.ok(ics.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
});

function createDomMock() {
  class MockElement {
    constructor(tag, attrs = {}, children = []) {
      this.tag = tag;
      this.attrs = {};
      this.children = [];
      this.listeners = new Map();
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.focused = false;
      for (const [name, value] of Object.entries(attrs ?? {})) {
        if (name.startsWith('on') && typeof value === 'function') {
          this.listeners.set(name.slice(2).toLowerCase(), value);
        } else if (value !== null && value !== undefined && value !== false) {
          this[name] = value;
          this.attrs[name] = value;
        }
      }
      this.append(...children);
      if (Object.hasOwn(attrs ?? {}, 'value')) {
        this.value = attrs.value ?? '';
      } else if (tag === 'select') {
        this.value = this.options[0]?.value ?? '';
      }
    }
    append(...items) {
      for (const item of items.flat(Infinity)) {
        if (item === null || item === undefined || item === false) continue;
        this.children.push(item instanceof MockElement ? item : String(item));
      }
    }
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    }
    get textContent() {
      return this.children.map(child => child instanceof MockElement ? child.textContent : child).join('');
    }
    set textContent(value) {
      this.children = value === '' || value === undefined || value === null ? [] : [String(value)];
    }
    get options() {
      return this.children.filter(child => child instanceof MockElement && child.tag === 'option');
    }
    get selectedOptions() {
      const options = this.options;
      return [options.find(option => String(option.value) === String(this.value)) ?? options[0]].filter(Boolean);
    }
    focus() {
      this.focused = true;
    }
    async trigger(type, event = {}) {
      const handler = this.listeners.get(type);
      if (handler) return await handler({ preventDefault() {}, currentTarget: this, target: this, ...event });
    }
    findAll(predicate, results = []) {
      for (const child of this.children) {
        if (!(child instanceof MockElement)) continue;
        if (predicate(child)) results.push(child);
        child.findAll(predicate, results);
      }
      return results;
    }
    querySelector(selector) {
      if (selector === 'details[open] > summary') {
        const detail = this.findAll(el => el.tag === 'details' && el.open)[0];
        return detail?.children.find(child => child instanceof MockElement && child.tag === 'summary') ?? null;
      }
      return null;
    }
  }
  return (tag, attrs, ...children) => new MockElement(tag, attrs, children);
}

test('studentRecordSearch deduplicates subjects case-insensitively, sorts periods naturally, and opens mixed-case records', () => {
  const h = createDomMock();
  const semester = semesterFor(dayNumber('2026-09-10'));
  const history = [
    { sessionId: 1, date: '2026-09-02', period: 'P10', subject: 'Maths', status: 'present' },
    { sessionId: 2, date: '2026-09-02', period: 'P2', subject: 'MATHS', status: 'absent' },
    { sessionId: 3, date: '2026-09-02', period: 'P1', subject: 'present', status: 'present' },
    { sessionId: 4, date: '2026-09-02', period: 'Lab A', subject: 'Maths', status: 'present' },
    { sessionId: 5, date: '2026-09-01', period: 1, subject: 'MATHS', status: 'present' },
    { sessionId: 6, date: '2026-09-01', period: 2, subject: 'Maths', status: 'absent' },
  ];
  const { panel, open } = studentRecordSearch({
    h,
    history,
    revisions: [],
    excuses: [],
    semester,
    correctionControl: () => null,
  });
  const [from, to] = panel.findAll(el => el.tag === 'input');
  const [subject, period, status] = panel.findAll(el => el.tag === 'select');
  const list = panel.findAll(el => el.tag === 'ul')[0];
  const summary = panel.findAll(el => el.tag === 'p' && el.role === 'status')[0];

  // Subject options are deduplicated case-insensitively and keep raw captions (not attendanceLabel).
  assert.deepEqual(
    subject.options.map(option => [option.value, option.textContent]),
    [['', 'All subjects'], ['Maths', 'Maths'], ['present', 'present']],
  );
  // Period options use natural ordering (numeric before/alongside P1, P2, P10, Lab A).
  assert.deepEqual(
    period.options.map(option => option.value),
    ['', '1', '2', 'Lab A', 'P1', 'P2', 'P10'],
  );
  // Status options map values to human-readable attendance labels.
  assert.deepEqual(
    status.options.map(option => [option.value, option.textContent]),
    [['', 'All statuses'], ['absent', 'Missed'], ['present', 'Attended']],
  );

  // Records on the same date follow natural period order.
  const summaries = () => list.children.map(item => item.children[0].children[0].textContent);
  assert.deepEqual(summaries(), [
    'Maths · 2026-09-02 · Period Lab A · Attended',
    'present · 2026-09-02 · Period P1 · Attended',
    'MATHS · 2026-09-02 · Period P2 · Missed',
    'Maths · 2026-09-02 · Period P10 · Attended',
    'MATHS · 2026-09-01 · Period 1 · Attended',
    'Maths · 2026-09-01 · Period 2 · Missed',
  ]);

  // Filtering by deduplicated subject matches both 'Maths' and 'MATHS'.
  subject.value = 'Maths';
  subject.trigger('change');
  assert.equal(summary.textContent, '5 matching classes');

  // Opening a record whose casing differs from the deduplicated option selects the option and focuses its summary.
  subject.value = '';
  from.value = '';
  to.value = '';
  assert.equal(open(2), true);
  assert.equal(panel.open, true);
  assert.equal(subject.value, 'Maths');
  assert.equal(period.value, 'P2');
  assert.equal(from.value, '2026-09-02');
  assert.equal(to.value, '2026-09-02');
  assert.equal(status.value, '');
  assert.deepEqual(summaries(), ['MATHS · 2026-09-02 · Period P2 · Missed']);
  const openedSummary = list.querySelector('details[open] > summary');
  assert.equal(openedSummary.focused, true);
  assert.equal(open(999), false);
});

test('goalEditor keeps subject picker interactive in readOnly mode and disables it while saving', async () => {
  const h = createDomMock();
  const today = dayNumber('2026-09-10');
  const semester = semesterFor(today);
  const history = [
    { sessionId: 1, date: '2026-09-01', period: 1, subject: 'Algorithms', status: 'present' },
    { sessionId: 2, date: '2026-09-02', period: 1, subject: 'Maths', status: 'absent' },
  ];
  const timeline = attendanceTimeline(history, ['Algorithms', 'Maths'], today);

  // Read-only mode: subject picker stays enabled so the student can inspect subjects.
  const readOnlyTools = studentSemesterTools({
    h,
    api: async () => { throw new Error('should not call api'); },
    notify: () => {},
    data: { holidays: [] },
    tools: { goals: [{ subjectKey: 'algorithms', target: 85 }], contacts: [] },
    timeline,
    history,
    semester,
    through: today,
    readOnly: true,
  });
  const readOnlyGoalSection = readOnlyTools.findAll(el => el.tag === 'details')[1];
  const readOnlyPicker = readOnlyGoalSection.findAll(el => el.tag === 'select')[0];
  const readOnlyInput = readOnlyGoalSection.findAll(el => el.tag === 'input')[0];
  const readOnlySubmit = readOnlyGoalSection.findAll(el => el.tag === 'button' && el.type === 'submit')[0];
  const readOnlyRemove = readOnlyGoalSection.findAll(el => el.tag === 'button' && el.type === 'button');
  assert.equal(readOnlyPicker.disabled, false);
  assert.equal(readOnlyInput.disabled, true);
  assert.equal(readOnlySubmit.disabled, true);
  assert.equal(readOnlyRemove.length, 0);

  // Interactive mode: picker, submit, and remove are disabled during save and restored in finally (including on error).
  let resolvePut;
  let rejectNext = false;
  const tools = { goals: [{ subjectKey: 'algorithms', target: 85 }], contacts: [] };
  const notifications = [];
  const interactiveTools = studentSemesterTools({
    h,
    api: () => new Promise((resolve, reject) => {
      resolvePut = value => (rejectNext ? reject(value) : resolve(value));
    }),
    notify: (message, kind) => notifications.push([message, kind]),
    data: { holidays: [] },
    tools,
    timeline,
    history,
    semester,
    through: today,
    readOnly: false,
  });
  const goalSection = interactiveTools.findAll(el => el.tag === 'details')[1];
  const form = goalSection.findAll(el => el.tag === 'form')[0];
  const picker = goalSection.findAll(el => el.tag === 'select')[0];
  const input = goalSection.findAll(el => el.tag === 'input')[0];
  const submit = goalSection.findAll(el => el.tag === 'button' && el.type === 'submit')[0];
  const remove = goalSection.findAll(el => el.tag === 'button' && el.type === 'button')[0];

  assert.equal(picker.disabled, false);
  assert.equal(remove.disabled, false);
  input.valueAsNumber = 90;
  const pendingSave = form.trigger('submit');
  assert.equal(picker.disabled, true);
  assert.equal(submit.disabled, true);
  assert.equal(remove.disabled, true);
  resolvePut({ subjectKey: 'algorithms', target: 90 });
  await pendingSave;
  assert.equal(picker.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(remove.disabled, false);
  assert.equal(tools.goals[0].target, 90);

  // Failed save still restores picker.disabled and submit.disabled cleanly.
  rejectNext = true;
  const failedSave = remove.trigger('click');
  assert.equal(picker.disabled, true);
  assert.equal(submit.disabled, true);
  assert.equal(remove.disabled, true);
  resolvePut(new Error('Network error'));
  await failedSave;
  assert.equal(picker.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(remove.disabled, false);
  assert.deepEqual(notifications.at(-1), ['Network error', 'error']);
});
