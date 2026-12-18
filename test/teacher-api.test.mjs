import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createApp } from '../server.mjs';

const password = 'attendance-api-test-password';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWQAAAAASUVORK5CYII=';
const classesPath = '/api/teacher/classes';
const followUpsPath = '/api/teacher/followups';
const correctionsPath = '/api/corrections';
const day = n => `2026-09-${String(n).padStart(2, '0')}`;
const sessionPath = id => `/api/sessions/${id}`;

async function startServer(t, seedDemo = true) {
  const { server } = createApp({ seedDemo, demoPasswords: { admin: password, teacher: password, student: password } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t) {
  const url = await startServer(t);
  const cookies = new Map();

  async function api(username, path, { method = 'GET', body, status = 200 } = {}) {
    if (!cookies.has(username)) {
      const response = await fetch(url + '/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(response.status, 200, `login for ${username}: ${await response.text()}`);
      cookies.set(username, response.headers.get('set-cookie').split(';')[0]);
    }
    const response = await fetch(url + path, {
      method, headers: { Cookie: cookies.get(username), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path} as ${username}: ${data?.error ?? response.status}`);
    return data;
  }

  const create = (resource, body) => api('admin', '/api/admin/' + resource, { method: 'POST', body, status: 201 });
  const { assignments } = await api('admin', '/api/admin/setup');
  const assignment = assignments.find(a => a.subject === 'Data Structures');
  const { sectionId } = assignment;
  const roster = await api('admin', `/api/admin/sections/${sectionId}/roster`);
  const first = roster.find(s => s.rollNumber === '001').id;
  const second = roster.find(s => s.rollNumber === '002').id;
  const reportPath = classesPath + '/' + assignment.id;
  const detail = id => api('teacher', sessionPath(id));
  const schedule = (n, period = 1) => create('schedule', { assignmentId: assignment.id, date: day(n), period });
  const marks = (one, two) => [{ studentId: first, status: one }, { studentId: second, status: two }];
  const save = (session, body) => api('teacher', sessionPath(session.id), {
    method: 'PUT', body: { version: session.version, ...body },
  });
  const cancel = session => api('admin', sessionPath(session.id), {
    method: 'DELETE', body: { version: session.version, reason: 'College holiday' },
  });
  async function publish(n, one = 'absent', two = 'absent', extra = {}) {
    return save(await schedule(n), { publish: true, marks: marks(one, two), ...extra });
  }
  const excuse = (studentId, n) => create('excuses', {
    studentId, firstDate: day(n), lastDate: day(n), reason: 'Field trip',
  });
  async function otherTeacher() {
    const teacher = await create('accounts', { username: 'colleague', role: 'teacher', password });
    return create('assignments', { teacherId: teacher.id, sectionId, subject: 'Algorithms' });
  }
  const addClassmate = () => create('accounts', { username: 'classmate', role: 'student', password, sectionId, studentId: second });
  const request = (session, username = 'student') => api(username, correctionsPath, {
    method: 'POST', body: { sessionId: session.id, reason: 'Please check the register' }, status: 201,
  });
  const batch = (requests, decision, { reason = 'Checked the register', username = 'teacher', status = 200 } = {}) =>
    api(username, correctionsPath + '/batch', {
      method: 'PUT', body: { requestIds: requests.map(r => r.id), decision, reason }, status,
    });
  return { api, assignment, reportPath, first, second, detail, schedule, save, cancel, marks, publish, excuse,
    otherTeacher, addClassmate, request, batch };
}

const standing = ({ attended, held, percent }) => ({ attended, held, percent });
const reportStudent = (report, id) => {
  const student = report.students.find(s => s.studentId === id);
  assert.ok(student, `Missing report row for student ${id}`);
  return student;
};

test('all four teacher modules are served at their registered URLs', async t => {
  const url = await startServer(t, false);
  for (const name of ['teacher-register', 'teacher-draft', 'teacher-classes', 'teacher-inbox']) {
    const response = await fetch(`${url}/${name}.mjs`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), /javascript/i);
    const expected = await readFile(new URL(`../public/${name}.mjs`, import.meta.url));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  }
});

test('annotations persist through drafts and immutable publications and stay private on student endpoints', async t => {
  const f = await fixture(t);
  const original = {
    [f.first]: { flag: 'late', note: 'private-register-note'.padEnd(300, 'x') },
    [f.second]: { flag: 'left_early', note: 'private-register-note for classmate' },
  };
  const updated = {
    [f.first]: { flag: null, note: 'private-register-note without a flag' },
    [f.second]: { flag: 'verify', note: 'private-register-note for review' },
  };
  let session = await f.schedule(1);
  const path = sessionPath(session.id);
  session = await f.save(session, { annotations: original, marks: f.marks('present', 'absent') });
  assert.deepEqual((await f.detail(session.id)).annotations, original);
  session = await f.save(session, { publish: true });
  assert.deepEqual(session.history.map(r => r.annotations), [original]);
  session = await f.save(session, { annotations: updated });
  assert.deepEqual(session.annotations, updated);
  assert.deepEqual(session.history.map(r => r.annotations), [original]);
  session = await f.save(session, { publish: true, reason: 'Reviewed notes' });
  const saved = await f.detail(session.id);
  assert.deepEqual(saved.annotations, updated);
  assert.deepEqual(saved.history.map(r => r.annotations), [original, updated]);
  for (const annotations of [
    { [f.first]: { flag: 'unrecognized' } },
    { [f.first]: { note: 'x'.repeat(301) } },
    { [Math.max(f.first, f.second) + 1]: { flag: 'late' } },
  ]) {
    await f.api('teacher', path, { method: 'PUT', body: { version: session.version, annotations }, status: 400 });
  }
  await f.api('student', path, { status: 403 });
  await f.api('student', path, { method: 'PUT', body: { version: session.version, annotations: {} }, status: 403 });
  assert.deepEqual(await f.detail(session.id), saved);
  for (const endpoint of ['/api/student', '/api/student/tools']) {
    assert.doesNotMatch(JSON.stringify(await f.api('student', endpoint)), /private-register-note|annotations|"flag"/i);
  }
});

test('follow-ups validate input, persist updates, and remain scoped to teacher and assignment', async t => {
  const f = await fixture(t);
  const other = await f.otherTeacher();
  const initial = { status: 'needs_discussion', note: 'n'.repeat(500), reminderDate: day(10) };
  const body = { assignmentId: f.assignment.id, studentId: f.first, ...initial };
  const put = (username, changes, status = 200) => f.api(username, followUpsPath, {
    method: 'PUT', body: { ...body, ...changes }, status,
  });
  const read = async () => reportStudent(await f.api('teacher', f.reportPath), f.first).followUp;
  function check(actual, expected) {
    const { status, note, reminderDate } = actual;
    assert.deepEqual({ status, note, reminderDate }, expected);
  }
  await put('teacher', {});
  check(await read(), initial);
  for (const invalid of [
    { status: 'invalid' }, { reminderDate: '2026-02-30' }, { note: 'x'.repeat(501) },
    { studentId: Math.max(f.first, f.second) + 1 },
  ]) await put('teacher', invalid, 400);
  await put('colleague', { status: null }, 403);
  await put('student', { status: null }, 403);
  check(await read(), initial);

  const update = { status: 'spoke', note: 'private-follow-up', reminderDate: day(11) };
  await put('teacher', update);
  check(await read(), update);
  const otherPath = classesPath + '/' + other.id;
  assert.equal(reportStudent(await f.api('colleague', otherPath), f.first).followUp, null);
  const otherNote = { status: 'adviser', note: 'Colleague note', reminderDate: null };
  await put('colleague', { assignmentId: other.id, ...otherNote });
  for (const endpoint of ['/api/student', '/api/student/tools']) {
    assert.doesNotMatch(JSON.stringify(await f.api('student', endpoint)), /private-follow-up|followUp/i);
  }
  await put('teacher', { status: 'completed', note: '', reminderDate: null });
  check(await read(), { status: 'completed', note: '', reminderDate: null });
  await put('teacher', { status: null, note: '', reminderDate: null });
  assert.equal(await read(), null);
  check(reportStudent(await f.api('colleague', otherPath), f.first).followUp, otherNote);
});

test('only a teacher may write teacher follow-ups', async t => {
  const f = await fixture(t);
  await f.api('admin', followUpsPath, {
    method: 'PUT', body: { assignmentId: f.assignment.id, studentId: f.first, status: 'spoke' }, status: 403,
  });
});

test('both class routes enforce assignment scope and validate date filters', async t => {
  const f = await fixture(t);
  const other = await f.otherTeacher();
  const otherPath = classesPath + '/' + other.id;
  assert.deepEqual((await f.api('teacher', classesPath)).classes.map(a => a.assignmentId), [f.assignment.id]);
  assert.deepEqual((await f.api('colleague', classesPath)).classes.map(a => a.assignmentId), [other.id]);
  await f.api('teacher', otherPath, { status: 403 });
  await f.api('colleague', f.reportPath, { status: 403 });
  for (const path of [classesPath, f.reportPath]) {
    await f.api('student', path, { status: 403 });
    for (const range of ['from=2026-02-30', 'to=invalid', 'from=2026-09-05&to=2026-09-04']) {
      await f.api('teacher', path + '?' + range, { status: 400 });
    }
  }
});

test('reports count the latest publication, apply inclusive date filters and match student attendance', async t => {
  const f = await fixture(t);
  await f.addClassmate();
  const firstMarks = ['present', 'absent', 'present', 'present', 'absent', 'absent', 'absent', 'absent'];
  const sessions = [];
  for (const [i, status] of firstMarks.entries()) {
    sessions.push(await f.publish(i + 1, status, 'present', { photo }));
  }
  await f.excuse(f.first, 6);
  // This draft has an existing publication. The first student's published mark still counts.
  await f.save(sessions[0], { marks: f.marks('absent', 'absent') });
  const draft = await f.save(await f.schedule(9), { marks: f.marks('present', 'present'), photo });
  const cancelled = await f.cancel(await f.publish(10, 'present', 'present', { photo }));
  const detail = await f.api('teacher', f.reportPath);
  const overview = await f.api('teacher', classesPath);
  for (const report of [detail, overview]) {
    assert.doesNotMatch(JSON.stringify(report), /"[^"]*photo[^"]*"\s*:|data:image\/|iVBORw0KGgo/i);
  }
  function checkSummary(data, expected) {
    for (const [key, value] of Object.entries(expected)) assert.equal(data[key], value, key);
  }
  const totals = { scheduledCount: 10, publishedCount: 8, pendingCount: 1, cancelledCount: 1,
    attended: 11, held: 15, percent: 73.33, belowCutoffCount: 1, belowMinimumCount: 1 };
  checkSummary(detail.summary, totals);
  checkSummary(overview.classes[0], totals);
  for (const id of [draft.id, cancelled.id]) {
    const row = detail.sessions.find(s => s.id === id);
    checkSummary(row, { heldCount: 0, presentCount: 0, absentCount: 0, excusedCount: 0 });
    assert.deepEqual(row.marks, {});
  }
  const rangeExcused = detail.sessions.find(s => s.id === sessions[5].id);
  checkSummary(rangeExcused, { heldCount: 1, presentCount: 1, absentCount: 0, excusedCount: 1, percent: 100 });
  assert.deepEqual(rangeExcused.marks, { [f.first]: 'excused', [f.second]: 'present' });
  const first = reportStudent(detail, f.first);
  checkSummary(first, { attended: 3, held: 7, percent: 42.86, excused: 1, absent: 4, consecutiveAbsences: 3,
    neededForMinimum: 9, neededForCutoff: 20 });
  assert.deepEqual(first.recentMarks, ['present', 'present', 'absent', 'absent', 'absent']);
  checkSummary(reportStudent(detail, f.second), { attended: 8, held: 8, percent: 100,
    consecutiveAbsences: 0, neededForMinimum: 0, neededForCutoff: 0 });
  for (const [id, user] of [[f.first, 'student'], [f.second, 'classmate']]) {
    const own = await f.api(user, '/api/student');
    const subject = own.subjects.find(s => s.subject === f.assignment.subject);
    assert.deepEqual(standing(reportStudent(detail, id)), standing(subject));
    assert.deepEqual(standing(subject), own.overall);
  }
  for (const [query, expectedDays] of [
    ['?from=' + day(4) + '&to=' + day(7), [4, 5, 6, 7]],
    ['?to=' + day(2), [1, 2]], ['?from=' + day(9), [9, 10]], ['?from=' + day(11), []],
  ]) {
    const filtered = await f.api('teacher', f.reportPath + query);
    const list = await f.api('teacher', classesPath + query);
    assert.deepEqual(filtered.sessions.map(s => s.date).sort(), expectedDays.map(day));
    checkSummary(list.classes[0], filtered.summary);
    if (expectedDays.length === 4) {
      checkSummary(filtered.summary, { attended: 5, held: 7, percent: 71.43, publishedCount: 4 });
      const student = reportStudent(filtered, f.first);
      checkSummary(student, { attended: 1, held: 3, percent: 33.33, excused: 1, consecutiveAbsences: 2,
        neededForMinimum: 5, neededForCutoff: 11 });
      assert.deepEqual(student.recentMarks, ['present', 'absent', 'absent']);
    }
  }
});

test('the correction inbox enriches pending requests and distinguishes each resolution', async t => {
  const f = await fixture(t);
  const sessions = [];
  const requests = [];
  for (let n = 1; n <= 6; n++) {
    const session = await f.publish(n);
    sessions.push(session);
    requests.push(await f.request(session));
  }
  await f.batch([requests[0]], 'approved');
  await f.batch([requests[1]], 'declined');
  await f.save(sessions[2], { publish: true, reason: 'Register reviewed', marks: f.marks('present', 'absent') });
  await f.excuse(f.first, 4);
  await f.cancel(sessions[4]);
  const outcomes = ['teacher_approved', 'teacher_declined', 'register_corrected', 'excused', 'cancelled', null];
  const states = ['approved', 'declined', 'approved', 'declined', 'declined', 'pending'];
  const own = await f.api('student', '/api/student');
  const inbox = await f.api('teacher', correctionsPath);
  assert.equal(inbox.length, requests.length);
  for (const [i, request] of requests.entries()) {
    const row = inbox.find(r => r.id === request.id);
    assert.equal(row.outcomeKind, outcomes[i]);
    assert.equal(row.state, states[i]);
    assert.equal(row.sectionName, f.assignment.sectionName);
    assert.equal(row.sessionState, i === 4 ? 'cancelled' : 'published');
    assert.deepEqual(row.subjectStanding, { attended: 2, held: 4, percent: 50 });
    assert.deepEqual(row.subjectStanding, standing(own.subjects[0]));
    assert.deepEqual(row.recentMarks, ['present', 'absent', 'present', 'absent']);
  }
  await f.otherTeacher();
  assert.deepEqual(await f.api('colleague', correctionsPath), []);
});

test('the outcome of a teacher decision is independent of the wording of its reason', async t => {
  const f = await fixture(t);
  const reasons = [
    'The approved absence applies to a different date.',
    'An approved absence covers this class.',
    'This class was cancelled.',
    'The published mark was corrected to present.',
  ];
  for (const [i, reason] of reasons.entries()) {
    const request = await f.request(await f.publish(i + 1));
    await f.batch([request], 'declined', { reason });
  }
  const inbox = await f.api('teacher', correctionsPath);
  assert.deepEqual(inbox.map(r => [r.state, r.outcomeKind]), reasons.map(() => ['declined', 'teacher_declined']));
});

test('same-day period labels preserve chronological streaks and recent marks', async t => {
  const f = await fixture(t);
  // Insert the later session first so its ID cannot stand in for period order.
  const later = await f.save(await f.schedule(1, 'P10'), { publish: true, marks: f.marks('absent', 'present') });
  await f.save(await f.schedule(1, 'P2'), { publish: true, marks: f.marks('present', 'present') });
  await f.request(later);
  const student = reportStudent(await f.api('teacher', f.reportPath), f.first);
  const [row] = await f.api('teacher', correctionsPath);
  assert.deepEqual({
    classMarks: student.recentMarks, consecutiveAbsences: student.consecutiveAbsences, inboxMarks: row.recentMarks,
  }, {
    classMarks: ['present', 'absent'], consecutiveAbsences: 1, inboxMarks: ['present', 'absent'],
  });
});

test('batch approval makes one publication and batch decline leaves the publication intact', async t => {
  const f = await fixture(t);
  await f.addClassmate();
  const annotations = { [f.first]: { flag: 'verify', note: 'Checked manually' } };
  for (const [n, decision] of [[1, 'approved'], [2, 'declined']]) {
    const before = await f.publish(n, 'absent', 'absent', { annotations, photo });
    const requests = [await f.request(before), await f.request(before, 'classmate')];
    const { sessionId, decided } = await f.batch(requests, decision, { reason: 'Both rolls checked' });
    assert.equal(sessionId, before.id);
    assert.deepEqual(decided.map(r => r.id).sort((a, b) => a - b), requests.map(r => r.id));
    const inbox = await f.api('teacher', correctionsPath);
    for (const { id } of requests) {
      const row = inbox.find(r => r.id === id);
      assert.equal(row.state, decision);
      assert.equal(row.outcomeKind, 'teacher_' + decision);
      assert.equal(row.decisionReason, 'Both rolls checked');
    }
    const after = await f.detail(before.id);
    if (decision === 'approved') {
      assert.equal(after.version, before.version + 1);
      assert.equal(after.history.length, before.history.length + 1);
      const metadata = ({ photo, ...revision }) => revision;
      assert.deepEqual(after.history.slice(0, -1).map(metadata), before.history.map(metadata));
      const revision = after.history.at(-1);
      assert.equal(revision.action, 'publish');
      assert.equal(revision.reason, 'Both rolls checked');
      assert.deepEqual(revision.marks, f.marks('present', 'present'));
      assert.deepEqual(after.marks, revision.marks);
      assert.deepEqual(after.annotations, annotations);
      assert.deepEqual(revision.annotations, annotations);
      assert.equal(revision.photo, photo);
      assert.equal(after.photo, photo);
    } else {
      assert.deepEqual(after, before);
    }
  }
});

test('rejected batches leave every request, register, and publication unchanged', async t => {
  const f = await fixture(t);
  await f.addClassmate();
  await f.otherTeacher();
  const one = await f.publish(1);
  const two = await f.publish(2);
  const a = await f.request(one);
  const b = await f.request(one, 'classmate');
  const c = await f.request(two);
  async function snapshot() {
    return { inbox: await f.api('teacher', correctionsPath), one: await f.detail(one.id), two: await f.detail(two.id) };
  }
  async function rejects(requests, status, username = 'teacher', decision = 'approved') {
    const before = await snapshot();
    await f.batch(requests, decision, { status, username });
    assert.deepEqual(await snapshot(), before);
  }
  for (const decision of ['approved', 'declined']) {
    await rejects([a, c], 400, 'teacher', decision);
    await rejects([a, b], 403, 'colleague', decision);
    await rejects([a, b], 403, 'student', decision);
  }
  const draft = await f.save(one, { marks: f.marks('present', 'present') });
  await rejects([a, b], 409);
  await f.save(draft, { publish: true, reason: 'Rechecked original register', marks: f.marks('absent', 'absent') });
  await f.excuse(f.second, 1);
  const inbox = await f.api('teacher', correctionsPath);
  assert.equal(inbox.find(r => r.id === a.id).state, 'pending');
  assert.equal(inbox.find(r => r.id === b.id).outcomeKind, 'excused');
  await rejects([a, b], 409);
  await rejects([a, b], 409, 'teacher', 'declined');
});
