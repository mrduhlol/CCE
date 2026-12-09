import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';

const passwords = { admin: 'admin-test-password', teacher: 'teacher-test-password', student: 'student-test-password' };

async function fixture(t) {
  const { server } = createApp({ demoPasswords: passwords });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = 'GET', body, cookie } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      data: text ? JSON.parse(text) : null,
      cookie: response.headers.get('set-cookie')?.split(';', 1)[0],
    };
  }

  async function login(username) {
    const result = await request('/api/login', { method: 'POST', body: { username, password: passwords[username] } });
    assert.equal(result.status, 200, `${username} login`);
    assert.ok(result.cookie, `${username} session cookie`);
    return result.cookie;
  }

  return { request, login };
}

test('demo accounts authenticate and portal permissions follow the session', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');

  assert.equal((await request('/api/admin/setup', { cookie: admin })).status, 200);
  assert.equal((await request('/api/sessions', { cookie: student })).status, 403);
  assert.equal((await request('/api/student', { cookie: teacher })).status, 403);
  assert.equal((await request('/api/student/tools', { cookie: teacher })).status, 403);
  assert.equal((await request('/api/student/goal', { method: 'PUT', cookie: teacher,
    body: { subject: 'Data Structures', target: 90 } })).status, 403);
  assert.equal((await request('/api/student/tools')).status, 401);

  await request('/api/logout', { method: 'POST', cookie: admin });
  assert.equal((await request('/api/admin/setup', { cookie: admin })).status, 401);
  assert.equal((await request('/api/me', { cookie: admin })).data, null);
});

test('teacher sign-in only issues sessions for teacher accounts', async t => {
  const { request, login } = await fixture(t);
  const student = await login('student');
  const rejected = await request('/api/teacher/login', { method: 'POST', cookie: student,
    body: { username: 'student', password: passwords.student } });

  assert.equal(rejected.status, 403);
  assert.equal(rejected.cookie, undefined);
  assert.equal((await request('/api/me', { cookie: student })).data.role, 'student');

  const accepted = await request('/api/teacher/login', { method: 'POST',
    body: { username: 'teacher', password: passwords.teacher } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.role, 'teacher');
  assert.ok(accepted.cookie);
  assert.equal((await request('/api/sessions', { cookie: accepted.cookie })).status, 200);
});

test('manual attendance stays hidden until published, supports correction and reports stats', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const setup = (await request('/api/admin/setup', { cookie: admin })).data;
  const assignment = setup.assignments.find(item => item.subject === 'Data Structures');
  assert.ok(assignment, 'demo Data Structures assignment exists');
  const roster = (await request(`/api/admin/sections/${assignment.sectionId}/roster`, { cookie: admin })).data;
  const studentProfile = roster.find(item => item.rollNumber === '001');
  assert.ok(studentProfile, 'demo student is in the assigned section roster');

  const scheduled = await request('/api/admin/schedule', {
    method: 'POST', cookie: admin,
    body: { assignmentId: assignment.id, date: '2026-12-03', period: 1 },
  });
  assert.equal(scheduled.status, 201);
  const sessionId = scheduled.data.id;
  const initial = await request(`/api/sessions/${sessionId}`, { cookie: teacher });

  const draft = await request(`/api/sessions/${sessionId}`, {
    method: 'PUT', cookie: teacher,
    body: { version: initial.data.version, marks: [{ studentId: studentProfile.id, status: 'present' }] },
  });
  assert.equal(draft.status, 200);
  const hidden = await request('/api/student', { cookie: student });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.data.overall.held, 0);
  assert.equal(hidden.data.pending[0].date, '2026-12-03');
  assert.equal(hidden.data.cutoff, 85);
  assert.deepEqual(hidden.data.assignedSubjects, ['Data Structures']);
  assert.equal(hidden.data.canViewDemo, true);
  assert.deepEqual(hidden.data.history, [{ sessionId, date: '2026-12-03', period: 1, subject: 'Data Structures', status: 'pending', publishedAt: null }]);

  const published = await request(`/api/sessions/${sessionId}`, {
    method: 'PUT', cookie: teacher, body: { version: draft.data.version, publish: true,
      marks: roster.map(item => ({ studentId: item.id, status: 'present' })) },
  });
  assert.equal(published.status, 200);
  const visible = await request('/api/student', { cookie: student });
  assert.deepEqual(visible.data.overall, { attended: 1, held: 1, percent: 100 });
  assert.deepEqual(visible.data.history.map(entry => entry.status), ['present']);
  assert.ok(Number.isFinite(Date.parse(visible.data.history[0].publishedAt)));

  const corrected = await request(`/api/sessions/${sessionId}`, {
    method: 'PUT', cookie: teacher,
    body: { version: published.data.version,
      marks: published.data.marks.map(item => item.studentId === studentProfile.id ? { ...item, status: 'absent' } : item) },
  });
  assert.equal(corrected.status, 200);
  const detail = await request(`/api/sessions/${sessionId}`, { cookie: teacher });
  assert.equal(detail.status, 200);
  assert.ok(JSON.stringify(detail.data).includes('absent'), 'correction is persisted');
  assert.equal((await request('/api/student', { cookie: student })).data.overall.percent, 100);
  const correction = await request(`/api/sessions/${sessionId}`, {
    method: 'PUT', cookie: teacher, body: { version: corrected.data.version, publish: true, reason: 'Register check' },
  });
  assert.equal(correction.status, 200);
  assert.equal(correction.data.history.length, 2);
  const updated = (await request('/api/student', { cookie: student })).data;
  assert.equal(updated.missed[0].date, '2026-12-03');
  assert.deepEqual(updated.history.map(entry => entry.status), ['absent']);
  assert.ok(Date.parse(updated.history[0].publishedAt) >= Date.parse(visible.data.history[0].publishedAt));
  const studentTools = (await request('/api/student/tools', { cookie: student })).data;
  assert.deepEqual(studentTools.revisions.map(({ action, status }) => ({ action, status })),
    [{ action: 'publish', status: 'present' }, { action: 'publish', status: 'absent' }]);
  assert.ok(studentTools.contacts.some(item => item.subject === 'Data Structures' && item.teacher === 'teacher'));
  assert.ok(studentTools.revisions.every(item => !('photo' in item) && !('marks' in item) && !('actorId' in item)));

  const goal = (subject, target) => request('/api/student/goal', { method: 'PUT', cookie: student, body: { subject, target } });
  assert.equal((await goal('Another section', 90)).status, 404);
  assert.equal((await goal('Data Structures', 110)).status, 400);
  assert.deepEqual((await goal('Data Structures', 90)).data, { subjectKey: 'data structures', target: 90 });
  const through = studentTools.revisions.at(-1).publishedAt;
  const markRead = value => request('/api/student/inbox', { method: 'PUT', cookie: student, body: { through: value } });
  assert.deepEqual((await markRead(through)).data, { readThrough: through });
  assert.deepEqual((await markRead('2020-01-01T00:00:00.000Z')).data, { readThrough: through });
  const afterLogin = (await request('/api/student/tools', { cookie: await login('student') })).data;
  assert.deepEqual(afterLogin.goals, [{ subjectKey: 'data structures', target: 90 }]);
  assert.equal(afterLogin.readThrough, through);
  await goal('data structures', null);
  assert.deepEqual((await request('/api/student/tools', { cookie: student })).data.goals, []);
});

test('duplicate schedule and attendance submissions are handled and CSV roster import is admin-only', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const setup = (await request('/api/admin/setup', { cookie: admin })).data;
  const section = setup.sections.find(item => item.name === 'Computer Science A');

  const payload = { assignmentId: setup.assignments[0].id, date: '2026-12-04', period: 1 };
  const first = await request('/api/admin/schedule', { method: 'POST', cookie: admin, body: payload });
  assert.equal(first.status, 201);
  const duplicate = await request('/api/admin/schedule', { method: 'POST', cookie: admin, body: payload });
  assert.equal(duplicate.status, 409);
  const oldPath = `/api/sessions/${first.data.id}`;
  const { data: oldSession } = await request(oldPath, { cookie: admin });
  const cancel = await request(oldPath, { method: 'DELETE', cookie: admin,
    body: { version: oldSession.version, reason: 'Replacement class required.' } });
  assert.equal(cancel.status, 200);
  const replacement = await request('/api/admin/schedule', { method: 'POST', cookie: admin, body: payload });
  assert.equal(replacement.status, 201);
  assert.notEqual(replacement.data.id, first.data.id);
  assert.equal((await request(oldPath, { cookie: admin })).data.state, 'cancelled');

  const roster = Buffer.from('roll_number,name\n003,New Student\n').toString('base64');
  assert.equal((await request(`/api/admin/sections/${section.id}/roster`, {
    method: 'POST', cookie: teacher, body: { format: 'csv', contents: roster },
  })).status, 403);
  const imported = await request(`/api/admin/sections/${section.id}/roster`, {
    method: 'POST', cookie: admin, body: { format: 'csv', contents: roster },
  });
  assert.equal(imported.status, 200);
  assert.ok(JSON.stringify(imported.data).includes('003'));
});

test('photo drafts stay private, reject stale edits, and accept teacher corrections before publishing', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments } = (await request('/api/admin/setup', { cookie: admin })).data;
  const { data: { id } } = await request('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: assignments[0].id, date: '2026-12-05', period: 2 },
  });
  const path = `/api/sessions/${id}`;
  const { data: initial } = await request(path, { cookie: teacher });
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRaoAAAAASUVORK5CYII=';
  const marks = initial.roster.map(({ id: studentId }) => ({ studentId, status: 'absent' }));
  const photoCorners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const draft = await request(path, { method: 'PUT', cookie: teacher,
    body: { version: initial.version, photo, photoCorners, marks, review: [marks[0].studentId] } });
  assert.equal(draft.status, 200);
  assert.equal(draft.data.photo, photo);
  assert.equal((await request(path, { cookie: student })).status, 403);
  assert.equal((await request(path, { method: 'PUT', cookie: teacher, body: { version: initial.version, marks } })).status, 409);
  const reopened = await request(path, { cookie: teacher });
  assert.equal(reopened.data.marks[0].status, 'absent');
  assert.deepEqual(reopened.data.review, [marks[0].studentId]);
  assert.deepEqual(reopened.data.photoCorners, photoCorners);
  assert.equal((await request(path, { method: 'PUT', cookie: teacher,
    body: { version: draft.data.version, publish: true },
  })).status, 409);
  marks[0].status = 'present';
  const publication = await request(path, { method: 'PUT', cookie: teacher, body: {
    version: draft.data.version, marks, review: [], publish: true,
  } });
  assert.equal(publication.status, 200);
  assert.equal(publication.data.photo, photo);
  assert.equal((await request('/api/student', { cookie: student })).data.overall.percent, 100);
});

test('student requests and date-range excuses update only the intended published marks', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments } = (await request('/api/admin/setup', { cookie: admin })).data;
  async function publishAbsence(date) {
    const scheduled = await request('/api/admin/schedule', { method: 'POST', cookie: admin,
      body: { assignmentId: assignments[0].id, date, period: 1 } });
    assert.equal(scheduled.status, 201);
    const sessionId = scheduled.data.id;
    const path = `/api/sessions/${sessionId}`;
    const { data: current } = await request(path, { cookie: teacher });
    const marks = current.roster.map(({ id: studentId }, index) => ({ studentId, status: index ? 'present' : 'absent' }));
    assert.equal((await request(path, {
      method: 'PUT', cookie: teacher, body: { version: current.version, publish: true, marks },
    })).status, 200);
    return { sessionId, studentId: current.roster[0].id };
  }
  const first = await publishAbsence('2026-12-10');
  const second = await publishAbsence('2026-12-11');
  const third = await publishAbsence('2026-12-12');
  const body = { sessionId: first.sessionId, reason: 'Please check roll 001.' };
  const filed = await request('/api/corrections', { method: 'POST', cookie: student, body });
  assert.equal(filed.status, 201);
  assert.equal((await request('/api/corrections', { method: 'POST', cookie: student, body })).status, 409);
  const decision = { decision: 'approved', reason: 'Confirmed against register.' };
  const route = `/api/corrections/${filed.data.id}`;
  assert.equal((await request(route, { method: 'PUT', cookie: student, body: decision })).status, 403);
  assert.equal((await request(route, { method: 'PUT', cookie: teacher, body: decision })).status, 200);
  assert.equal((await request('/api/corrections', { cookie: student })).data[0].state, 'approved');
  const laterRequest = async sessionId => (await request('/api/corrections', {
    method: 'POST', cookie: student, body: { sessionId, reason: 'Check the paper.' },
  })).data.id;
  const excusedRequest = await laterRequest(second.sessionId);
  const cancelledRequest = await laterRequest(third.sessionId);
  const thirdPath = `/api/sessions/${third.sessionId}`;
  const { data: thirdDetail } = await request(thirdPath, { cookie: admin });
  assert.equal((await request(thirdPath, { method: 'DELETE', cookie: admin,
    body: { version: thirdDetail.version, reason: 'Class cancelled.' },
  })).status, 200);
  assert.deepEqual((await request('/api/student', { cookie: student })).data.overall, { attended: 1, held: 2, percent: 50 });
  assert.equal((await request('/api/admin/excuses', { method: 'POST', cookie: admin,
    body: { studentId: first.studentId, firstDate: '2026-12-11', lastDate: '2026-12-14', reason: 'Approved college event.' },
  })).status, 201);
  assert.equal((await request(`/api/corrections/${excusedRequest}`, { method: 'PUT', cookie: teacher, body: decision })).status, 409);
  const history = (await request('/api/corrections', { cookie: student })).data;
  assert.equal(history.find(item => item.id === excusedRequest).decisionReason, 'An approved absence covers this class.');
  assert.equal(history.find(item => item.id === cancelledRequest).decisionReason, 'This class was cancelled.');
  const { overall, missed, excused } = (await request('/api/student', { cookie: student })).data;
  assert.deepEqual(overall, { attended: 1, held: 1, percent: 100 });
  assert.deepEqual(missed, []);
  assert.equal(excused[0].sessionId, second.sessionId);
});

test('additional teacher and student logins remain scoped to their records', async t => {
  const { request, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments } = (await request('/api/admin/setup', { cookie: admin })).data;
  const { data: roster } = await request(`/api/admin/sections/${assignments[0].sectionId}/roster`, { cookie: admin });
  async function createLogin(username, role, scope = {}) {
    const password = 'temporary-test-password';
    assert.equal((await request('/api/admin/accounts', {
      method: 'POST', cookie: admin, body: { username, password, role, ...scope },
    })).status, 201);
    const result = await request('/api/login', { method: 'POST', body: { username, password } });
    assert.equal(result.status, 200);
    return result.cookie;
  }
  const secondTeacher = await createLogin('second-teacher', 'teacher');
  const secondStudent = await createLogin('second-student', 'student', {
    sectionId: assignments[0].sectionId, studentId: roster[1].id,
  });
  const { data: session } = await request('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: assignments[0].id, date: '2026-12-13', period: 1 },
  });
  const path = `/api/sessions/${session.id}`;
  const { data: detail } = await request(path, { cookie: teacher });
  const marks = roster.map(({ id: studentId }, index) => ({ studentId, status: index ? 'present' : 'absent' }));
  const update = { version: detail.version, marks, publish: true };
  assert.deepEqual((await request('/api/sessions', { cookie: secondTeacher })).data, []);
  assert.equal((await request(path, { cookie: secondTeacher })).status, 403);
  assert.equal((await request(path, { method: 'PUT', cookie: secondTeacher, body: update })).status, 403);
  assert.equal((await request(path, { method: 'PUT', cookie: teacher, body: update })).status, 200);
  assert.equal((await request('/api/student', { cookie: student })).data.overall.percent, 0);
  const otherDashboard = (await request('/api/student', { cookie: secondStudent })).data;
  assert.equal(otherDashboard.overall.percent, 100);
  assert.equal(otherDashboard.canViewDemo, false);
  const correction = await request('/api/corrections', { method: 'POST', cookie: student,
    body: { sessionId: session.id, reason: 'Please check the register.' } });
  assert.equal(correction.status, 201);
  assert.deepEqual((await request('/api/corrections', { cookie: secondStudent })).data, []);
  assert.deepEqual((await request('/api/corrections', { cookie: secondTeacher })).data, []);
  assert.equal((await request(`/api/corrections/${correction.data.id}`, {
    method: 'PUT', cookie: secondTeacher, body: { decision: 'approved', reason: 'Test scope.' },
  })).status, 403);
});
