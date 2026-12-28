import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, STAFF_TEACHERS } from '../server.mjs';

function cookieHeader(response) {
  return response.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
}

async function startApp() {
  const app = createApp({ database: ':memory:' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  const request = (path, { method = 'GET', cookie, body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: base } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const login = async (username, password) => {
    const res = await request('/api/login', { method: 'POST', body: { username, password } });
    assert.equal(res.status, 200);
    return cookieHeader(res);
  };
  return { app, request, login };
}

test('mailbox module is served and admin-to-teacher notifications track delivery and read state', async () => {
  const { app, request, login } = await startApp();
  try {
    const asset = await request('/mailbox.mjs');
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);

    const adminCookie = await login('admin', app.credentials.admin);
    const teacherCookie = await login('teacher', app.credentials.teacher);
    const studentCookie = await login('student', app.credentials.student);

    // Create a second teacher to verify direct vs broadcast scoping
    const createTeacher = await request('/api/admin/accounts', {
      method: 'POST',
      cookie: adminCookie,
      body: { username: 'teacher2', password: 'teacher2345', role: 'teacher' },
    });
    assert.equal(createTeacher.status, 201);
    const teacher2 = await createTeacher.json();
    const teacher2Cookie = await login('teacher2', 'teacher2345');

    // Student cannot access mailbox endpoints
    assert.equal((await request('/api/mail', { cookie: studentCookie })).status, 403);
    assert.equal((await request('/api/mail', { method: 'POST', cookie: studentCookie, body: { subject: 'Hi', body: 'Test' } })).status, 403);
    assert.equal((await request('/api/mail', { method: 'POST', cookie: teacherCookie, body: { subject: 'Hi', body: 'Test' } })).status, 403);
    assert.equal((await request('/api/mail/read', { method: 'PUT', cookie: adminCookie, body: { all: true } })).status, 403);

    // Admin fetches mailbox and sees both teachers
    const adminInitial = await (await request('/api/mail', { cookie: adminCookie })).json();
    assert.ok(adminInitial.teachers.some(t => t.username === 'teacher'));
    assert.ok(adminInitial.teachers.some(t => t.username === 'teacher2'));
    const teacher1 = adminInitial.teachers.find(t => t.username === 'teacher');
    for (const recipientId of [undefined, '', [teacher1.id], true]) {
      const rejected = await request('/api/mail', {
        method: 'POST', cookie: adminCookie,
        body: { recipientId, subject: 'Private', body: 'For one teacher only' },
      });
      assert.equal(rejected.status, 400);
    }

    // Admin sends a direct notice to teacher1 and a broadcast to all teachers
    const directRes = await request('/api/mail', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        recipientId: teacher1.id,
        subject: 'Modify Period 2 attendance',
        body: 'Please update Roll 01 to present per principal approval.',
      },
    });
    assert.equal(directRes.status, 201);
    const directMsg = await directRes.json();
    assert.equal(directMsg.recipientName, 'teacher');

    const broadcastRes = await request('/api/mail', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        recipientId: null,
        subject: 'Friday register deadline',
        body: 'Publish all pending attendance before 4 PM.',
      },
    });
    assert.equal(broadcastRes.status, 201);
    const broadcastMsg = await broadcastRes.json();
    assert.equal(broadcastMsg.recipientName, 'All teachers');

    // teacher1 sees both messages (unreadCount = 2); teacher2 sees only the broadcast (unreadCount = 1)
    const t1Box = await (await request('/api/mail', { cookie: teacherCookie })).json();
    assert.equal(t1Box.unreadCount, 2);
    assert.equal(t1Box.messages.length, 2);

    const t2Box = await (await request('/api/mail', { cookie: teacher2Cookie })).json();
    assert.equal(t2Box.unreadCount, 1);
    assert.equal(t2Box.messages.length, 1);
    assert.equal(t2Box.messages[0].id, broadcastMsg.id);

    // teacher2 cannot mark teacher1's direct message as read
    assert.equal((await request('/api/mail/read', {
      method: 'PUT',
      cookie: teacher2Cookie,
      body: { messageId: directMsg.id },
    })).status, 404);

    // teacher1 marks direct message read, then marks all read
    const invalidRead = await request('/api/mail/read', {
      method: 'PUT', cookie: teacherCookie, body: { all: 'false' },
    });
    assert.equal(invalidRead.status, 400);
    const readOne = await (await request('/api/mail/read', {
      method: 'PUT',
      cookie: teacherCookie,
      body: { messageId: directMsg.id },
    })).json();
    assert.equal(readOne.unreadCount, 1);

    const readAll = await (await request('/api/mail/read', {
      method: 'PUT',
      cookie: teacherCookie,
      body: { all: true },
    })).json();
    assert.equal(readAll.unreadCount, 0);

    // Admin sees readCount updated
    const adminAfter = await (await request('/api/mail', { cookie: adminCookie })).json();
    const sentDirect = adminAfter.messages.find(m => m.id === directMsg.id);
    assert.equal(sentDirect.readCount, 1);
  } finally {
    await new Promise(resolve => app.server.close(resolve));
  }
});

test('seeded staff teachers have avatars served and can sign in with their credentials', async () => {
  const app = createApp({ database: ':memory:', seedDemo: false, seedStaffTeachers: true });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(STAFF_TEACHERS.length, 19);
    const sample = STAFF_TEACHERS[0];
    const loginRes = await fetch(`${base}/api/teacher/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ username: sample.username, password: sample.password }),
    });
    assert.equal(loginRes.status, 200);
    const user = await loginRes.json();
    assert.equal(user.username, sample.username);
    assert.equal(user.role, 'teacher');
    assert.equal(user.avatar, sample.avatar);

    for (const staff of STAFF_TEACHERS) {
      const img = await fetch(`${base}${staff.avatar}`);
      assert.equal(img.status, 200, `Missing avatar for ${staff.username}`);
      assert.equal(img.headers.get('content-type'), 'image/jpeg');
    }
  } finally {
    await new Promise(resolve => app.server.close(resolve));
  }
});
