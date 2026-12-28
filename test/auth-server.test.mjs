import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../auth.mjs';
import { createApp } from '../server.mjs';

const passwords = { admin: 'admin-test-password', teacher: 'teacher-test-password', student: 'student-test-password' };
const newPassword = 'new-test-password';
const invalidCredentials = { username: 'unknown', password: 'wrong-password' };
const studentConflict = { error: 'An account already exists for this student.' };

async function fixture(t) {
  const { server } = createApp({ demoPasswords: passwords });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  const { port } = server.address();

  function request(path, { method = 'GET', body, cookie, headers = {}, chunked = false } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path, method, agent: false, headers: {
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
        ...(payload === undefined || chunked ? {} : { 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      } }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const content = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            data: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(content) : content,
            headers: res.headers,
            cookie: res.headers['set-cookie']?.[0].split(';', 1)[0],
          });
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.setTimeout(10_000, () => req.destroy(new Error(`${method} ${path} timed out`)));
      if (chunked) {
        req.setHeader('Transfer-Encoding', 'chunked');
        req.write(payload.slice(0, 8192));
        req.end(payload.slice(8192));
      } else {
        req.end(payload);
      }
    });
  }

  function login(username, { password = passwords[username], teacherPortal = false, cookie } = {}) {
    return request(teacherPortal ? '/api/teacher/login' : '/api/login', {
      method: 'POST', body: { username, password }, cookie,
    });
  }

  async function adminCookie() {
    const result = await login('admin');
    assert.equal(result.status, 200);
    assert.ok(result.cookie);
    return result.cookie;
  }

  return { request, login, adminCookie };
}

async function scheduledSession(request, cookie) {
  const setup = await request('/api/admin/setup', { cookie });
  assert.equal(setup.status, 200);
  const { id: assignmentId } = setup.data.assignments[0];
  const scheduled = await request('/api/admin/schedule', {
    method: 'POST', cookie, body: { assignmentId, date: '2026-12-03', period: 1 },
  });
  assert.equal(scheduled.status, 201);
  const path = `/api/sessions/${scheduled.data.id}`;
  const detail = await request(path, { cookie });
  assert.equal(detail.status, 200);
  return { path, version: detail.data.version };
}

test('account creation and concurrent logins complete through their HTTP endpoints', async t => {
  const { request, login, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const [created, me] = await Promise.all([
    request('/api/admin/accounts', {
      method: 'POST', cookie, body: { username: 'new-teacher', password: newPassword, role: 'teacher' },
    }),
    request('/api/me', { cookie }),
  ]);
  assert.equal(created.status, 201);
  assert.equal(me.status, 200);
  assert.equal(me.data.role, 'admin');
  assert.deepEqual(created.data, { id: created.data.id, username: 'new-teacher', role: 'teacher', studentId: null, avatar: null });

  const [first, second, rejected] = await Promise.all([
    login('new-teacher', { password: newPassword, teacherPortal: true }),
    login('new-teacher', { password: newPassword }),
    login('new-teacher', { password: 'wrong-password' }),
  ]);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.cookie, undefined);
  for (const result of [first, second]) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, created.data);
    assert.ok(result.cookie);
    const current = await request('/api/me', { cookie: result.cookie });
    assert.equal(current.status, 200);
    assert.deepEqual(current.data, created.data);
  }
  assert.notEqual(first.cookie, second.cookie);
});

test('auth defers account insertion and session issuance until hashing completes', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const auth = createAuth(db);
  const readCount = table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  const credentials = { username: 'async-teacher', password: newPassword };
  const creation = auth.createAccount({ ...credentials, role: 'teacher' });
  const accountsBeforeHash = readCount('accounts');
  const account = await creation;
  assert.equal(accountsBeforeHash, 0);
  assert.equal(readCount('accounts'), 1);

  const cookies = [];
  const response = { setHeader: (name, value) => cookies.push([name, value]) };
  const login = auth.login({}, response, credentials, 'teacher');
  const sessionsBeforeHash = readCount('sessions');
  assert.deepEqual(await login, account);
  assert.equal(sessionsBeforeHash, 0);
  assert.equal(readCount('sessions'), 1);
  assert.equal(cookies.length, 1);
});

test('the eleventh failed password login from one peer is rate limited', async t => {
  const { request, login } = await fixture(t);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const result = await request('/api/login', {
      method: 'POST', body: { ...invalidCredentials, username: `unknown-${attempt}` },
    });
    assert.equal(result.status, 401, `attempt ${attempt}`);
    assert.equal(result.cookie, undefined);
  }
  const result = await request('/api/login', { method: 'POST', body: invalidCredentials });
  assert.equal(result.status, 429);
  assert.equal(result.cookie, undefined);
  assert.equal((await login('teacher')).status, 429);
});

test('teacher portal role mismatches count toward the same peer limit', async t => {
  const { login } = await fixture(t);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const result = await login('student', { teacherPortal: true });
    assert.equal(result.status, 403, `attempt ${attempt}`);
    assert.equal(result.cookie, undefined);
  }
  assert.equal((await login('student', { teacherPortal: true })).status, 429);
  assert.equal((await login('teacher')).status, 429);
});

test('concurrent auth failures all count toward the peer limit', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const auth = createAuth(db);
  const req = { socket: { remoteAddress: '127.0.0.1' } };
  const res = { setHeader: () => assert.fail('Failed login issued a cookie') };
  const failures = Array.from({ length: 10 }, () => auth.login(req, res, invalidCredentials));
  assert.deepEqual(await Promise.all(failures), Array(10).fill(null));
  await assert.rejects(auth.login(req, res, invalidCredentials), { status: 429 });
});

test('leading and trailing whitespace are rejected on account creation and login', async t => {
  const { request, login, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  for (const username of [' teacher', 'teacher ']) {
    const created = await request('/api/admin/accounts', {
      method: 'POST', cookie, body: { username, password: passwords.teacher, role: 'teacher' },
    });
    assert.equal(created.status, 400, JSON.stringify(username));
    const signedIn = await login(username, { password: passwords.teacher });
    assert.equal(signedIn.status, 401, JSON.stringify(username));
    assert.equal(signedIn.cookie, undefined);
  }
  assert.equal((await login('teacher')).status, 200);
});

test('one student account survives concurrent creation and teacher student IDs are stripped', async t => {
  const { request, login, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const setup = await request('/api/admin/setup', { cookie });
  assert.equal(setup.status, 200);
  const sectionId = setup.data.sections[0].id;
  const roster = await request(`/api/admin/sections/${sectionId}/roster`, { cookie });
  assert.equal(roster.status, 200);
  const studentId = roster.data.find(student => student.rollNumber === '002').id;
  const create = (username, role) => request('/api/admin/accounts', {
    method: 'POST', cookie, body: { username, role, password: newPassword, sectionId, studentId },
  });

  const teacher = await create('unlinked-teacher', 'teacher');
  assert.equal(teacher.status, 201);
  assert.equal(teacher.data.studentId, null);
  const signedIn = await login('unlinked-teacher', { password: newPassword });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(signedIn.data, teacher.data);

  const results = await Promise.all([create('first-student', 'student'), create('second-student', 'student')]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  assert.equal(results.find(result => result.status === 201).data.studentId, studentId);
  assert.deepEqual(results.find(result => result.status === 409).data, studentConflict);
  const retry = await create('third-student', 'student');
  assert.equal(retry.status, 409);
  assert.deepEqual(retry.data, studentConflict);
});

test('auth can initialize a legacy database containing duplicate student IDs', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE accounts (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'teacher', 'student')),
      student_id INTEGER,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL
    ) STRICT;
    INSERT INTO accounts (username, role, student_id, password_salt, password_hash) VALUES
      ('legacy-student-a', 'student', 1, '', ''), ('legacy-student-b', 'student', 1, '', '');
  `);
  assert.doesNotThrow(() => createAuth(db), 'Existing duplicate student IDs must not prevent startup');
});

test('malformed session cookies are ignored and do not prevent login', async t => {
  const { request, login } = await fixture(t);
  const malformed = 'unrelated=1; cce_session=%E0%A4%A';
  const current = await request('/api/me', { cookie: malformed });
  assert.equal(current.status, 200);
  assert.equal(current.data, null);
  const signedIn = await login('teacher', { cookie: malformed });
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.cookie, /^cce_session=[A-Za-z0-9_-]{43}$/);
  assert.deepEqual((await request('/api/me', { cookie: signedIn.cookie })).data, signedIn.data);
});

test('the HTTP boundary rejects a non-local Host and sends security headers', async t => {
  const { request } = await fixture(t);
  const rejected = await request('/api/me', { headers: { Host: 'example.test' } });
  const accepted = await request('/');
  assert.equal(rejected.status, 403);
  assert.equal(accepted.status, 200);
  for (const result of [rejected, accepted]) {
    assert.match(result.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(result.headers['x-content-type-options'], 'nosniff');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['referrer-policy'], 'no-referrer');
  }
});

test('POST, PUT and DELETE reject cross-site fetches and mismatched origins', async t => {
  const { request, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const { path, version } = await scheduledSession(request, cookie);
  const mutations = [
    { method: 'POST', path: '/api/admin/sections', body: { name: 'CSRF test section' } },
    { method: 'PUT', path, body: { version } },
    { method: 'DELETE', path, body: { version, reason: 'CSRF test' } },
  ];
  for (const { method, path, body } of mutations) {
    for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'http://example.test' }]) {
      const result = await request(path, { method, body, cookie, headers });
      assert.equal(result.status, 403, `${method} with ${Object.keys(headers)[0]}`);
      assert.deepEqual(result.data, { error: 'Use this app to submit the request.' });
    }
  }
  assert.equal((await request(path, { cookie })).data.version, version);
});

test('JSON endpoints reject non-JSON content types', async t => {
  const { request, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const { path, version } = await scheduledSession(request, cookie);
  const headers = { 'Content-Type': 'text/plain' };
  const [post, put, remove] = await Promise.all([
    request('/api/login', { method: 'POST', body: invalidCredentials, headers }),
    request(path, { method: 'PUT', body: { version }, cookie, headers }),
    request(path, { method: 'DELETE', body: { version, reason: 'Test cancellation' }, cookie, headers }),
  ]);
  for (const result of [post, put, remove]) {
    assert.equal(result.status, 415);
    assert.deepEqual(result.data, { error: 'Send the request as JSON.' });
  }
});

test('session DELETE enforces its 16 KiB cap for declared and streamed lengths', async t => {
  const { request, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const { path, version } = await scheduledSession(request, cookie);
  const body = { version, reason: 'Test cancellation', padding: '' };
  body.padding = 'x'.repeat(16 * 1024 + 1 - Buffer.byteLength(JSON.stringify(body)));
  for (const chunked of [false, true]) {
    const result = await request(path, { method: 'DELETE', body, cookie, chunked });
    assert.equal(result.status, 413, chunked ? 'chunked body' : 'declared Content-Length');
    assert.deepEqual(result.data, { error: 'This upload is too large.' });
  }
  assert.equal((await request(path, { cookie })).data.version, version);
  body.padding = body.padding.slice(1);
  const accepted = await request(path, { method: 'DELETE', body, cookie });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.state, 'cancelled');
});

test('session photo updates reject invalid base64 characters and mismatched magic bytes', async t => {
  const { request, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const { path, version } = await scheduledSession(request, cookie);
  for (const photo of ['data:image/png;base64,%%%=', 'data:image/png;base64,/9j/']) {
    const result = await request(path, { method: 'PUT', body: { version, photo }, cookie });
    assert.equal(result.status, 400, photo);
  }
  assert.equal((await request(path, { cookie })).data.version, version);
});

test('session photo updates reject invalid base64 padding even with the declared magic bytes', async t => {
  const { request, adminCookie } = await fixture(t);
  const cookie = await adminCookie();
  const { path, version } = await scheduledSession(request, cookie);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWQAAAAASUVORK5CYII=';
  const result = await request(path, {
    method: 'PUT', body: { version, photo: `data:image/png;base64,${png}=` }, cookie,
  });
  assert.equal(result.status, 400);
  assert.equal((await request(path, { cookie })).data.version, version);
});
