import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAttendance } from '../attendance.mjs';
import { createApp } from '../server.mjs';

const passwords = { admin: 'admin-test-password', teacher: 'teacher-test-password', student: 'student-test-password' };

const registerPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRaoAAAAASUVORK5CYII=';

async function fixture(t, database) {
  const { server } = createApp({ database, demoPasswords: passwords });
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

  async function expectResponse(path, options, status = 200) {
    const result = await request(path, options);
    assert.equal(result.status, status, `${options.method ?? 'GET'} ${path}: ${result.data?.error ?? result.status}`);
    return result.data;
  }

  return { request, login, expectResponse };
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

test('admin-approved coverage grants only one register until revocation or publication', async t => {
  const { login, request, expectResponse } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments: [assigned], coverageEligibility } = await expectResponse('/api/admin/setup', { cookie: admin });
  assert.deepEqual(coverageEligibility, []);
  const password = 'synthetic-cover-password';
  const candidate = await expectResponse('/api/admin/accounts', {
    method: 'POST', cookie: admin, body: { role: 'teacher', username: 'synthetic-cover', password },
  }, 201);
  const path = '/api/admin/coverage-eligibility';
  const body = { teacherId: candidate.id, active: true, subjects: ['Data Structures'], version: 0 };
  const save = (cookie, patch = {}) => request(path, { method: 'PUT', cookie, body: { ...body, ...patch } });
  for (const cookie of [teacher, student]) assert.equal((await save(cookie)).status, 403);
  assert.equal((await save()).status, 401);
  for (const invalid of [{ teacherId: 999999 }, { subjects: [] }, { subjects: ['Unknown subject'] }, { active: 'true' }]) {
    assert.equal((await save(admin, invalid)).status, 400);
  }
  assert.deepEqual((await save(admin, { subjects: ['data structures', 'Data Structures'] })).data, { version: 1 });
  assert.equal((await save(admin)).status, 409);
  const { coverageEligibility: [approved] } = await expectResponse('/api/admin/setup', { cookie: admin });
  assert.deepEqual(approved, { teacherId: candidate.id, active: true, subjects: body.subjects, version: 1,
    updatedAt: approved.updatedAt });
  const cover = await request('/api/login', { method: 'POST', body: { username: 'synthetic-cover', password } });
  assert.equal(cover.status, 200);
  const session = await expectResponse('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: assigned.id, date: '2026-12-03', period: 1 },
  }, 201);
  assert.deepEqual(await expectResponse('/api/sessions', { cookie: cover.cookie }), []);
  await expectResponse(`/api/sessions/${session.id}`, { cookie: cover.cookie }, 403);
  await expectResponse(`/api/sessions/${session.id}`, {
    method: 'PUT', cookie: cover.cookie, body: { version: session.version, marks: [] },
  }, 403);
  const pathFor = id => `/api/sessions/${id}`;
  const coverage = (cookie, version, teacherId) => request(`/api/admin/sessions/${session.id}/coverage`, {
    method: 'PUT', cookie, body: { version, teacherId },
  });
  assert.equal((await coverage(teacher, session.version, candidate.id)).status, 403);
  assert.equal((await coverage(student, session.version, candidate.id)).status, 403);
  assert.equal((await coverage(undefined, session.version, candidate.id)).status, 401);
  const substituteSection = await expectResponse('/api/admin/sections', {
    method: 'POST', cookie: admin, body: { name: 'Synthetic cover section' },
  }, 201);
  await expectResponse(`/api/admin/sections/${substituteSection.id}/roster`, {
    method: 'POST', cookie: admin, body: {
      format: 'csv', contents: Buffer.from('roll_number,name\n001,Synthetic Learner\n').toString('base64'),
    },
  });
  const assignment = await expectResponse('/api/admin/assignments', {
    method: 'POST', cookie: admin, body: { sectionId: substituteSection.id, teacherId: candidate.id, subject: 'Data Structures' },
  }, 201);
  const schedule = (period, status = 201) => expectResponse('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: assignment.id, date: '2026-12-03', period },
  }, status);
  const clash = await schedule('01');
  assert.equal((await coverage(admin, session.version, candidate.id)).status, 409);
  await expectResponse(pathFor(clash.id), {
    method: 'DELETE', cookie: admin, body: { version: clash.version, reason: 'Synthetic conflict removed' },
  });
  const unrelated = await expectResponse('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: assigned.id, date: '2026-12-03', period: 2 },
  }, 201);
  const grant = await coverage(admin, session.version, candidate.id);
  assert.equal(grant.status, 200);
  assert.equal(grant.data.teacherId, assigned.teacherId);
  assert.equal(grant.data.coverTeacherId, candidate.id);
  assert.equal(grant.data.version, session.version + 1);
  assert.ok((await expectResponse('/api/sessions', { cookie: cover.cookie })).some(item => item.id === session.id));
  await schedule(1, 409);
  await expectResponse(pathFor(unrelated.id), { cookie: cover.cookie }, 403);
  await expectResponse(`/api/teacher/classes/${assigned.id}`, { cookie: cover.cookie }, 403);
  const detail = await expectResponse(pathFor(session.id), { cookie: cover.cookie });
  const marks = detail.roster.map(({ id: studentId }, index) => ({ studentId, status: index ? 'present' : 'absent' }));
  const saveRegister = (cookie, version, publish = false) => request(pathFor(session.id), {
    method: 'PUT', cookie, body: { marks, version, publish },
  });
  assert.equal((await saveRegister(teacher, session.version)).status, 409);
  assert.equal((await saveRegister(teacher, detail.version)).status, 403);
  const draft = await saveRegister(cover.cookie, detail.version);
  assert.equal(draft.status, 200);
  const revoked = await coverage(admin, draft.data.version, null);
  assert.equal(revoked.status, 200);
  await expectResponse(pathFor(session.id), { cookie: cover.cookie }, 403);
  assert.equal((await saveRegister(cover.cookie, draft.data.version)).status, 403);
  assert.deepEqual((await expectResponse(pathFor(session.id), { cookie: teacher })).marks, []);
  const reassigned = await coverage(admin, revoked.data.version, candidate.id);
  assert.equal(reassigned.status, 200);
  const publication = await saveRegister(cover.cookie, reassigned.data.version, true);
  assert.equal(publication.status, 200);
  assert.equal(publication.data.history.at(-1).actorUsername, 'synthetic-cover');
  assert.equal((await coverage(admin, publication.data.version, null)).status, 409);
  await expectResponse(pathFor(session.id), { cookie: cover.cookie }, 403);
  const correction = await expectResponse('/api/corrections', {
    method: 'POST', cookie: student, body: { sessionId: session.id, reason: 'Synthetic request' },
  }, 201);
  await expectResponse(`/api/corrections/${correction.id}`, {
    method: 'PUT', cookie: cover.cookie, body: { decision: 'approved', reason: 'Synthetic decision' },
  }, 403);
  const history = await expectResponse(`/api/admin/sessions/${session.id}/history`, { cookie: admin });
  assert.deepEqual(history.map(({ action, actorUsername }) => [action, actorUsername]),
    [['publish', 'synthetic-cover'], ['assign', 'admin'], ['revoke', 'admin'], ['assign', 'admin']]);
  assert.deepEqual((await save(admin, { active: false, subjects: [], version: 1 })).data, { version: 2 });
  assert.equal((await expectResponse('/api/admin/setup', { cookie: admin })).coverageEligibility[0].active, false);
});

test('admin scheduling rejects teacher clashes across sections and releases cancelled slots', async t => {
  const { login, expectResponse, request } = await fixture(t);
  const admin = await login('admin');
  const { assignments: [first] } = await expectResponse('/api/admin/setup', { cookie: admin });
  const post = (path, body, status = 201) => expectResponse(path, { method: 'POST', cookie: admin, body }, status);
  const section = await post('/api/admin/sections', { name: 'Synthetic second section' });
  await post(`/api/admin/sections/${section.id}/roster`, {
    format: 'csv', contents: Buffer.from('roll_number,name\n001,Synthetic Student\n').toString('base64'),
  }, 200);
  const second = await post('/api/admin/assignments', { sectionId: section.id, teacherId: first.teacherId, subject: 'Synthetic class' });
  const date = '2026-12-03';
  const original = await post('/api/admin/schedule', { assignmentId: first.id, date, period: 1 });
  const conflict = await request('/api/admin/schedule', {
    method: 'POST', cookie: admin, body: { assignmentId: second.id, date, period: '01' },
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /teacher already has a class/i);
  assert.deepEqual((await expectResponse('/api/sessions', { cookie: admin })).map(session => session.id), [original.id]);
  await expectResponse(`/api/sessions/${original.id}`, {
    method: 'DELETE', cookie: admin, body: { version: original.version, reason: 'Synthetic cancellation' },
  });
  await post('/api/admin/schedule', { assignmentId: second.id, date, period: 1 });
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
  const photo = registerPhoto;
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
  const beforeDecision = await request('/api/student', { cookie: student });
  assert.equal(beforeDecision.data.history.find(item => item.sessionId === first.sessionId).status, 'absent');
  assert.equal((await request(route, { method: 'PUT', cookie: student, body: decision })).status, 403);
  assert.equal((await request(route, { method: 'PUT', cookie: teacher, body: decision })).status, 200);
  assert.equal((await request('/api/corrections', { cookie: student })).data[0].state, 'approved');
  const snapshotPath = '/api/student/snapshot';
  const snapshot = await request(snapshotPath, { cookie: student });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.data.requests[0].state, 'approved');
  assert.equal(snapshot.data.attendance.history.find(item => item.sessionId === first.sessionId).status, 'present');
  assert.equal(snapshot.data.attendance.overall.attended, 1);
  assert.ok(snapshot.data.tools.revisions.length);
  for (const cookie of [teacher, admin]) assert.equal((await request(snapshotPath, { cookie })).status, 403);
  assert.equal((await request(snapshotPath)).status, 401);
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

test('corrections and approvals share one stored photo and expose only the last publication as evidence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cce-attendance-'));
  const database = join(dir, 'attendance.sqlite');
  const { expectResponse, login } = await fixture(t, database);
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments } = await expectResponse('/api/admin/setup', { cookie: admin });
  const { id } = await expectResponse('/api/admin/schedule', { method: 'POST', cookie: admin,
    body: { assignmentId: assignments[0].id, date: '2026-12-14', period: 1 } }, 201);
  const path = `/api/sessions/${id}`;
  const read = () => expectResponse(path, { cookie: teacher });
  let detail = await read();
  const marks = detail.roster.map(({ id: studentId }) => ({ studentId, status: 'absent' }));
  const save = body => expectResponse(path, { method: 'PUT', cookie: teacher, body: { version: detail.version, ...body } });
  detail = await save({ marks, photo: registerPhoto, publish: true });

  for (let i = 0; i < 2; i++) {
    const filed = await expectResponse('/api/corrections', { method: 'POST', cookie: student,
      body: { sessionId: id, reason: 'Please check my mark.' } }, 201);
    await expectResponse(`/api/corrections/${filed.id}`, { method: 'PUT', cookie: admin,
      body: { decision: 'approved', reason: 'Checked the register.' } });
    detail = await read();
    assert.equal(detail.history.at(-1).photo, registerPhoto);
    assert.ok(detail.history.slice(0, -1).every(entry => entry.photo === null));
    if (i === 0) detail = await save({ marks, photo: registerPhoto, publish: true, reason: 'Rechecked attendance.' });
  }
  assert.deepEqual(detail.history.map(entry => entry.actorUsername), ['teacher', 'admin', 'teacher', 'admin']);
  assert.deepEqual(db.prepare('SELECT data FROM attendance_photos').all().map(row => row.data), [registerPhoto]);
  const revisions = db.prepare(`SELECT r.photo, p.data FROM attendance_revisions r
    LEFT JOIN attendance_photos p ON p.hash = r.photo_hash WHERE r.session_id = ?`).all(id);
  assert.equal(revisions.length, 4);
  assert.ok(revisions.every(row => row.photo === null && row.data === registerPhoto));
  assert.equal(db.prepare('SELECT draft_photo FROM attendance_sessions WHERE id = ?').get(id).draft_photo, null);

  await save({ photo: null });
  detail = await read();
  assert.equal(detail.photo, null);
  assert.deepEqual(detail.history.map(entry => entry.photo), [null, null, null, registerPhoto]);
  await expectResponse(path, { method: 'DELETE', cookie: admin, body: { version: detail.version, reason: 'Cancelled.' } });
  detail = await read();
  assert.equal(detail.history.at(-1).action, 'cancel');
  assert.deepEqual(detail.history.map(entry => entry.photo), [null, null, null, registerPhoto, null]);
  const historyPath = `/api/admin/sessions/${id}/history`;
  const audit = await expectResponse(historyPath, { cookie: admin });
  assert.deepEqual(audit, detail.history.toReversed().map(({ version, action, actorUsername, createdAt }) =>
    ({ version, action, actorUsername, createdAt })));
  await expectResponse(historyPath, { cookie: teacher }, 403);
  await expectResponse(historyPath, { cookie: student }, 403);
  await expectResponse(historyPath, {}, 401);
  await expectResponse('/api/admin/sessions/999999/history', { cookie: admin }, 404);
});

function standalone(t, teacherId = 17) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  const attendance = createAttendance(db);
  const teacher = { id: teacherId, role: 'teacher' };
  const { id: sectionId } = attendance.addSection({ name: 'A' });
  const [profile] = attendance.importRoster(sectionId, [{ rollNumber: '001', name: 'Alex' }]);
  const { id: assignmentId } = attendance.assignTeacher({ sectionId, teacherId: teacher.id, subject: 'Math' });
  const schedule = period => attendance.schedule({ assignmentId, date: '2026-12-14', period }).id;
  return { db, attendance, teacher, student: { studentId: profile.id, role: 'student' }, schedule };
}

test('legacy inline draft and revision photos can be read, published and approved without an accounts table', t => {
  const { db, attendance, teacher, student, schedule } = standalone(t);
  const draftId = schedule(1);
  const publishedId = schedule(2);
  const marks = [{ studentId: student.studentId, status: 'absent' }];
  attendance.save(teacher, draftId, { version: 1, marks });
  attendance.save(teacher, publishedId, { version: 1, marks, publish: true });
  // Recreate both the schema and the data layout from before photos were stored by hash.
  db.exec(`ALTER TABLE attendance_sessions DROP COLUMN draft_photo_hash;
    ALTER TABLE attendance_revisions DROP COLUMN photo_hash;
    DROP TABLE attendance_photos;`);
  db.prepare('UPDATE attendance_sessions SET draft_photo = ?').run(registerPhoto);
  db.prepare('UPDATE attendance_revisions SET photo = ?').run(registerPhoto);
  const migrated = createAttendance(db);
  const draft = migrated.detail(teacher, draftId);
  assert.equal(draft.photo, registerPhoto);
  assert.deepEqual(draft.history, []);
  const published = migrated.save(teacher, draftId, { version: draft.version, publish: true });
  assert.equal(published.history[0].photo, registerPhoto);
  const legacy = migrated.detail(teacher, publishedId);
  assert.deepEqual(legacy.history.map(entry => [entry.photo, entry.actorId, entry.actorUsername]),
    [[registerPhoto, teacher.id, null]]);
  const filed = migrated.requestCorrection(student, { sessionId: publishedId, reason: 'Check my mark.' });
  assert.equal(migrated.decideCorrection(teacher, filed.id, { decision: 'approved', reason: 'Confirmed.' }).state, 'approved');
  const corrected = migrated.detail(teacher, publishedId);
  assert.equal(corrected.photo, registerPhoto);
  assert.deepEqual(corrected.history.map(entry => entry.photo), [null, registerPhoto]);
  assert.deepEqual(corrected.marks, [{ studentId: student.studentId, status: 'present' }]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('draft photo removal preserves shared evidence and releases the last unpublished copy', t => {
  const { db, attendance, teacher, schedule } = standalone(t);
  const first = schedule(1);
  const second = schedule(2);
  const save = (id, photo) => attendance.save(teacher, id, { version: attendance.detail(teacher, id).version, photo });
  save(first, registerPhoto);
  save(second, registerPhoto);
  save(first, null);
  assert.equal(attendance.detail(teacher, second).photo, registerPhoto);
  save(second, null);
  assert.equal(db.prepare('SELECT count(*) AS count FROM attendance_photos').get().count, 0);
});

test('standalone student tools return publication history without an accounts table', t => {
  const { attendance, teacher, student, schedule } = standalone(t);
  const id = schedule(1);
  attendance.save(teacher, id, { version: 1, publish: true,
    marks: [{ studentId: student.studentId, status: 'present' }] });
  assert.deepEqual(attendance.studentTools(student.studentId).revisions.map(entry => entry.status), ['present']);
});

test('a standalone teacher with a text ID can approve a correction to their publication', t => {
  const { attendance, teacher, student, schedule } = standalone(t, 'teacher-id');
  const id = schedule(1);
  attendance.save(teacher, id, { version: 1, publish: true,
    marks: [{ studentId: student.studentId, status: 'absent' }] });
  const filed = attendance.requestCorrection(student, { sessionId: id, reason: 'Please check the register.' });
  attendance.decideCorrection(teacher, filed.id, { decision: 'approved', reason: 'Verified.' });
  const detail = attendance.detail(teacher, id);
  assert.equal(detail.history.at(-1).actorId, teacher.id);
  assert.equal(detail.marks[0].status, 'present');
});

test('section, subject and period accept their maximum lengths, and an empty roster blocks scheduling', async t => {
  const { expectResponse, login } = await fixture(t);
  const cookie = await login('admin');
  const { teachers } = await expectResponse('/api/admin/setup', { cookie });
  const post = (path, body, status) => expectResponse(`/api/admin/${path}`, { method: 'POST', cookie, body }, status);
  await post('sections', { name: 'S'.repeat(101) }, 400);
  const section = await post('sections', { name: 'S'.repeat(100) }, 201);
  const scope = { sectionId: section.id, teacherId: teachers[0].id };
  await post('assignments', { ...scope, subject: 'M'.repeat(101) }, 400);
  const assigned = await post('assignments', { ...scope, subject: 'M'.repeat(100) }, 201);
  const slot = { assignmentId: assigned.id, date: '2026-12-14', period: 'P'.repeat(32) };
  const rejected = await post('schedule', slot, 409);
  assert.equal(rejected.error, 'Import the section roster before scheduling a class.');
  await post(`sections/${section.id}/roster`, {
    format: 'csv', contents: Buffer.from('roll_number,name\n001,Alex\n').toString('base64'),
  }, 200);
  await post('schedule', { ...slot, period: 'P'.repeat(33) }, 400);
  const scheduled = await post('schedule', slot, 201);
  assert.equal(scheduled.period, slot.period);
  assert.equal((await expectResponse(`/api/sessions/${scheduled.id}`, { cookie })).roster.length, 1);
});

test('publication, correction, decision, excuse and cancellation reasons accept 1000 characters and reject 1001', async t => {
  const { expectResponse, login } = await fixture(t);
  const admin = await login('admin');
  const teacher = await login('teacher');
  const student = await login('student');
  const { assignments } = await expectResponse('/api/admin/setup', { cookie: admin });
  const { id } = await expectResponse('/api/admin/schedule', { method: 'POST', cookie: admin,
    body: { assignmentId: assignments[0].id, date: '2026-12-14', period: 1 } }, 201);
  const sessionPath = `/api/sessions/${id}`;
  const initial = await expectResponse(sessionPath, { cookie: teacher });
  const marks = initial.roster.map(({ id: studentId }) => ({ studentId, status: 'absent' }));
  async function checkReason(path, method, cookie, body, acceptedStatus = 200) {
    const reason = 'r'.repeat(1000);
    await expectResponse(path, { method, cookie, body: { ...body, reason: reason + 'r' } }, 400);
    return expectResponse(path, { method, cookie, body: { ...body, reason } }, acceptedStatus);
  }
  const publication = await checkReason(sessionPath, 'PUT', teacher, { version: initial.version, publish: true, marks });
  const correction = await checkReason(sessionPath, 'PUT', teacher, { version: publication.version, publish: true });
  const filed = await checkReason('/api/corrections', 'POST', student, { sessionId: id }, 201);
  await checkReason(`/api/corrections/${filed.id}`, 'PUT', teacher, { decision: 'declined' });
  await checkReason('/api/admin/excuses', 'POST', admin, {
    studentId: marks[0].studentId, firstDate: '2026-12-14', lastDate: '2026-12-14',
  }, 201);
  await checkReason(sessionPath, 'DELETE', admin, { version: correction.version });
});

test('publishing without a photo hides earlier evidence while retaining the original revision', t => {
  const { db, attendance, teacher, student, schedule } = standalone(t);
  const id = schedule(1);
  const original = attendance.save(teacher, id, { version: 1, publish: true, photo: registerPhoto,
    marks: [{ studentId: student.studentId, status: 'absent' }] });
  attendance.save(teacher, id, { version: original.version, publish: true, photo: null,
    reason: 'Removed incorrect photo.' });
  const detail = attendance.detail(teacher, id);
  assert.equal(detail.photo, null);
  assert.deepEqual(detail.history.map(entry => entry.photo), [null, null]);
  assert.equal(db.prepare(`SELECT p.data FROM attendance_revisions r
    JOIN attendance_photos p ON p.hash = r.photo_hash
    WHERE r.session_id = ? AND r.version = ?`).get(id, original.version).data, registerPhoto);
});
