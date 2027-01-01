import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { createAuth } from './auth.mjs';
import { createAttendance } from './attendance.mjs';
import { parseRoster } from './roster.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/teacher', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/mailbox.mjs', ['mailbox.mjs', 'text/javascript; charset=utf-8']],
  ['/scan.mjs', ['scan.mjs', 'text/javascript; charset=utf-8']],
  ['/admin.mjs', ['admin.mjs', 'text/javascript; charset=utf-8']],
  ['/teacher.mjs', ['teacher.mjs', 'text/javascript; charset=utf-8']],
  ['/teacher-register.mjs', ['teacher-register.mjs', 'text/javascript; charset=utf-8']],
  ['/teacher-draft.mjs', ['teacher-draft.mjs', 'text/javascript; charset=utf-8']],
  ['/teacher-classes.mjs', ['teacher-classes.mjs', 'text/javascript; charset=utf-8']],
  ['/teacher-inbox.mjs', ['teacher-inbox.mjs', 'text/javascript; charset=utf-8']],
  ['/student.mjs', ['student.mjs', 'text/javascript; charset=utf-8']],
  ['/student-chart.mjs', ['student-chart.mjs', 'text/javascript; charset=utf-8']],
  ['/student-demo.mjs', ['student-demo.mjs', 'text/javascript; charset=utf-8']],
  ['/student-tools.mjs', ['student-tools.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/cce-crest.png', ['cce-crest.png', 'image/png']],
  ['/student-portal.webp', ['student-portal.webp', 'image/webp']],
  ['/teacher-classroom.webp', ['teacher-classroom.webp', 'image/webp']],
  ['/manrope.woff2', ['manrope.woff2', 'font/woff2']],
]);

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJson(req, limit = 8 * 1024 * 1024) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    fail(415, 'Send the request as JSON.');
  }
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    fail(413, 'This upload is too large.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      fail(413, 'This upload is too large.');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'The request contains invalid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Send a JSON object.');
  return body;
}

function requireRole(user, ...roles) {
  if (!user) fail(401, 'Sign in to continue.');
  if (!roles.includes(user.role)) fail(403, 'This action requires a different portal.');
}

function validPhoto(photo) {
  if (typeof photo !== 'string' || photo.length > 7_000_000 || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
    fail(400, 'Upload a JPEG or PNG up to 5 MB.');
  }
  const encoded = photo.slice(photo.indexOf(',') + 1);
  const bytes = Buffer.from(encoded, 'base64');
  if (encoded.length % 4 !== 0 || bytes.toString('base64') !== encoded) {
    fail(400, 'The photo is invalid or exceeds 5 MB.');
  }
  const jpeg = photo.startsWith('data:image/jpeg') && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  const png = photo.startsWith('data:image/png') && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!(jpeg || png) || bytes.length > 5 * 1024 * 1024) fail(400, 'The photo is invalid or exceeds 5 MB.');
  return photo;
}

function prepareDemo(db, auth, attendance, passwords) {
  if (db.prepare('SELECT value FROM local_settings WHERE key = ?').get('demo-ready')) return false;

  const section = attendance.sections().find(item => item.name === 'Computer Science A') ??
    attendance.addSection({ name: 'Computer Science A' });
  const profiles = attendance.importRoster(section.id, [
    { rollNumber: '001', name: 'Demo Student' },
    { rollNumber: '002', name: 'Demo Classmate' },
  ]);
  auth.ensureAccount({ username: 'admin', password: passwords.admin, role: 'admin' });
  auth.ensureAccount({ username: 'teacher', password: passwords.teacher, role: 'teacher' });
  auth.ensureAccount({ username: 'student', password: passwords.student, role: 'student',
    studentId: profiles.find(profile => profile.rollNumber === '001').id });
  const teacher = auth.listAccounts('teacher').find(account => account.username === 'teacher');
  if (!attendance.assignments().some(item => item.sectionId === section.id && item.subject === 'Data Structures')) {
    attendance.assignTeacher({ sectionId: section.id, subject: 'Data Structures', teacherId: teacher.id });
  }
  db.prepare('INSERT INTO local_settings VALUES (?, ?)').run('demo-ready', '1');
  return true;
}

function newPasswords() {
  return Object.fromEntries(['admin', 'teacher', 'student'].map(role => [role, randomBytes(18).toString('base64url')]));
}

function localDemoPasswords(file) {
  try {
    writeFileSync(file, JSON.stringify(newPasswords(), null, 2), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

export const STAFF_TEACHERS = [
  { name: 'Priya Sharma', username: 'priya.sharma', password: 'priya12', avatar: '/avatars/priya.sharma.jpg' },
  { name: 'Ananya Nair', username: 'ananya.nair', password: 'ananya12', avatar: '/avatars/ananya.nair.jpg' },
  { name: 'Kavya Iyer', username: 'kavya.iyer', password: 'kavya12', avatar: '/avatars/kavya.iyer.jpg' },
  { name: 'Meera Patel', username: 'meera.patel', password: 'meera12', avatar: '/avatars/meera.patel.jpg' },
  { name: 'Rohan Verma', username: 'rohan.verma', password: 'rohan12', avatar: '/avatars/rohan.verma.jpg' },
  { name: 'Divya Menon', username: 'divya.menon', password: 'divya12', avatar: '/avatars/divya.menon.jpg' },
  { name: 'Sneha Kulkarni', username: 'sneha.kulkarni', password: 'sneha12', avatar: '/avatars/sneha.kulkarni.jpg' },
  { name: 'Lakshmi Rao', username: 'lakshmi.rao', password: 'lakshmi12', avatar: '/avatars/lakshmi.rao.jpg' },
  { name: 'Arjun Desai', username: 'arjun.desai', password: 'arjun12', avatar: '/avatars/arjun.desai.jpg' },
  { name: 'Pooja Joshi', username: 'pooja.joshi', password: 'pooja12', avatar: '/avatars/pooja.joshi.jpg' },
  { name: 'Vikram Singh', username: 'vikram.singh', password: 'vikram12', avatar: '/avatars/vikram.singh.jpg' },
  { name: 'Neha Gupta', username: 'neha.gupta', password: 'neha12', avatar: '/avatars/neha.gupta.jpg' },
  { name: 'Karthik Reddy', username: 'karthik.reddy', password: 'karthik12', avatar: '/avatars/karthik.reddy.jpg' },
  { name: 'Aditi Bhat', username: 'aditi.bhat', password: 'aditi12', avatar: '/avatars/aditi.bhat.jpg' },
  { name: 'Shreya Pillai', username: 'shreya.pillai', password: 'shreya12', avatar: '/avatars/shreya.pillai.jpg' },
  { name: 'Nandini Shetty', username: 'nandini.shetty', password: 'nandini12', avatar: '/avatars/nandini.shetty.jpg' },
  { name: 'Siddharth Kapoor', username: 'siddharth.kapoor', password: 'siddharth12', avatar: '/avatars/siddharth.kapoor.jpg' },
  { name: 'Nikhil Hegde', username: 'nikhil.hegde', password: 'nikhil12', avatar: '/avatars/nikhil.hegde.jpg' },
  { name: 'Deepika Kamath', username: 'deepika.kamath', password: 'deepika12', avatar: '/avatars/deepika.kamath.jpg' },
];

export function createApp({ database = ':memory:', seedDemo = true, seedStaffTeachers = false, demoPasswords, holidays = [], subjectContacts = {} } = {}) {
  if (database !== ':memory:') mkdirSync(dirname(database), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  db.exec('CREATE TABLE IF NOT EXISTS local_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const auth = createAuth(db);
  const attendance = createAttendance(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS teacher_coverage_eligibility (
      teacher_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      subjects TEXT NOT NULL CHECK (json_valid(subjects) AND json_type(subjects) = 'array'),
      version INTEGER NOT NULL CHECK (version >= 1),
      updated_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    ) STRICT
  `);
  const readEligibility = db.prepare(`
    SELECT teacher_id AS teacherId, active, subjects, version, updated_at AS updatedAt
    FROM teacher_coverage_eligibility
  `);
  const saveEligibility = db.prepare(`
    INSERT INTO teacher_coverage_eligibility (teacher_id, active, subjects, version, updated_by, updated_at)
    SELECT id, ?, ?, 1, ?, ? FROM accounts
    WHERE id = ? AND role = 'teacher' AND (? = 0 OR EXISTS (
      SELECT 1 FROM teacher_coverage_eligibility WHERE teacher_id = accounts.id
    ))
    ON CONFLICT (teacher_id) DO UPDATE SET
      active = excluded.active, subjects = excluded.subjects, version = teacher_coverage_eligibility.version + 1,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at
    WHERE teacher_coverage_eligibility.version = ?
    RETURNING version
  `);
  const passwords = demoPasswords ?? newPasswords();
  const credentials = seedDemo && prepareDemo(db, auth, attendance, passwords) ? passwords : null;
  if (seedStaffTeachers) {
    for (const staff of STAFF_TEACHERS) {
      auth.ensureAccount({ username: staff.username, password: staff.password, role: 'teacher', avatar: staff.avatar });
    }
  }
  const demoStudent = seedDemo && db.prepare(`
    SELECT a.id FROM accounts a
    JOIN attendance_students st ON st.id = a.student_id
    JOIN attendance_sections sec ON sec.id = st.section_id
    WHERE a.username = 'student' AND a.role = 'student' AND st.roll_number = '001'
      AND sec.name = 'Computer Science A'
      AND EXISTS (SELECT 1 FROM local_settings WHERE key = 'demo-ready')
  `).get();

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; style-src 'self'; base-uri 'none'; form-action 'self'");
    try {
      const host = req.headers.host;
      if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host ?? '')) fail(403, 'Open this pilot on localhost.');
      if ((req.method !== 'GET' && req.method !== 'HEAD') &&
          (req.headers['sec-fetch-site'] === 'cross-site' ||
           (req.headers.origin && req.headers.origin !== `http://${host}`))) {
        fail(403, 'Use this app to submit the request.');
      }
      const { pathname: path, searchParams } = new URL(req.url, `http://${host}`);
      const method = req.method;
      if (method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        let data;
        try {
          data = readFileSync(new URL(`./public/${file}`, import.meta.url));
        } catch (error) {
          if (error.code === 'ENOENT') fail(404, 'This page is not available yet.');
          throw error;
        }
        res.writeHead(200, { 'Content-Type': type });
        if (path === '/teacher') {
          data = data.toString('utf8').replace('data-sign-in="general"', 'data-sign-in="teacher"')
            .replace('<title>CCE Attendance</title>', '<title>Teacher Sign In | CCE Attendance</title>');
        }
        return res.end(data);
      }
      const avatarMatch = method === 'GET' && path.match(/^\/avatars\/([a-z0-9._-]+\.jpg)$/);
      if (avatarMatch) {
        let data;
        try {
          data = readFileSync(new URL(`./public/avatars/${avatarMatch[1]}`, import.meta.url));
        } catch (error) {
          if (error.code === 'ENOENT') fail(404, 'Avatar not found.');
          throw error;
        }
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end(data);
      }
      if (!path.startsWith('/api/')) fail(404, 'Page not found.');
      if (method === 'POST' && (path === '/api/login' || path === '/api/teacher/login')) {
        const requiredRole = path === '/api/teacher/login' ? 'teacher' : undefined;
        const user = await auth.login(req, res, await readJson(req, 16 * 1024), requiredRole);
        if (!user) fail(401, 'The username or password is incorrect.');
        return json(res, user);
      }
      let user = auth.current(req);
      if (method === 'GET' && path === '/api/me') return json(res, user);
      if (method === 'POST' && path === '/api/logout') {
        auth.logout(req, res);
        return json(res, null);
      }
      if (method === 'GET' && ['/api/student', '/api/student/tools', '/api/student/snapshot'].includes(path)) {
        requireRole(user, 'student');
        const studentAttendance = () => ({
          ...attendance.studentAttendance(user.studentId), canViewDemo: demoStudent?.id === user.id, holidays,
        });
        const studentTools = () => {
          const tools = attendance.studentTools(user.studentId);
          const contacts = tools.contacts.map(({ subject, username }) => {
            const contact = username && Object.hasOwn(subjectContacts, username) ? subjectContacts[username] : null;
            return {
              subject,
              teacher: typeof contact?.name === 'string' && contact.name.trim() || username,
              channel: typeof contact?.channel === 'string' && contact.channel.trim() || 'Contact the college office.',
            };
          });
          return { ...tools, contacts };
        };
        if (path === '/api/student') return json(res, studentAttendance());
        if (path === '/api/student/tools') return json(res, studentTools());
        db.exec('BEGIN');
        let snapshot;
        try {
          snapshot = { attendance: studentAttendance(), tools: studentTools(), requests: attendance.correctionRequests(user) };
        } finally {
          db.exec('ROLLBACK');
        }
        return json(res, snapshot);
      }
      if (method === 'PUT' && (path === '/api/student/goal' || path === '/api/student/inbox')) {
        requireRole(user, 'student');
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, 'student');
        return json(res, path === '/api/student/goal' ? attendance.setStudentGoal(user.studentId, body) :
          attendance.markStudentInboxRead(user.studentId, body.through));
      }
      if (method === 'GET' && path === '/api/corrections') {
        requireRole(user, 'student', 'teacher', 'admin');
        return json(res, attendance.correctionRequests(user));
      }
      if (method === 'GET' && path === '/api/mail') {
        requireRole(user, 'admin', 'teacher');
        const data = attendance.mailMessages(user);
        return json(res, user.role === 'admin' ? { ...data, teachers: auth.listAccounts('teacher') } : data);
      }
      if (method === 'POST' && path === '/api/mail') {
        requireRole(user, 'admin');
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, 'admin');
        const recipientId = body.recipientId === 'all' ? null : body.recipientId;
        let recipientName = 'All teachers';
        if (recipientId !== null) {
          if (!Number.isSafeInteger(recipientId) && !(typeof recipientId === 'string' && /^\d+$/.test(recipientId))) {
            fail(400, 'Choose a teacher or explicitly select all teachers.');
          }
          const teacher = auth.listAccounts('teacher').find(account => account.id === Number(recipientId));
          if (!teacher) fail(400, 'Choose a teacher account.');
          recipientName = teacher.username;
        }
        return json(res, attendance.sendMail(user, { ...body, recipientId: recipientId === null ? null : Number(recipientId), recipientName }), 201);
      }
      if (method === 'PUT' && path === '/api/mail/read') {
        requireRole(user, 'teacher');
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, 'teacher');
        return json(res, attendance.markMailRead(user, body));
      }
      if (method === 'POST' && path === '/api/corrections') {
        requireRole(user, 'student');
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, 'student');
        return json(res, attendance.requestCorrection(user, body), 201);
      }
      const teacherClass = path.match(/^\/api\/teacher\/classes(?:\/(\d+))?$/);
      if (method === 'GET' && teacherClass) {
        requireRole(user, 'admin', 'teacher');
        const range = { from: searchParams.get('from') ?? undefined, to: searchParams.get('to') ?? undefined };
        return json(res, teacherClass[1]
          ? attendance.teacherClassReport(user, Number(teacherClass[1]), range)
          : attendance.teacherClasses(user, range));
      }
      if (method === 'PUT' && (path === '/api/teacher/followups' || path === '/api/corrections/batch')) {
        const followUp = path === '/api/teacher/followups';
        const roles = followUp ? ['teacher'] : ['admin', 'teacher'];
        requireRole(user, ...roles);
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, ...roles);
        return json(res, followUp
          ? attendance.setTeacherFollowUp(user, body)
          : attendance.decideCorrectionBatch(user, body));
      }
      const correction = path.match(/^\/api\/corrections\/(\d+)$/);
      if (method === 'PUT' && correction) {
        requireRole(user, 'admin', 'teacher');
        const body = await readJson(req, 16 * 1024);
        user = auth.current(req);
        requireRole(user, 'admin', 'teacher');
        return json(res, attendance.decideCorrection(user, Number(correction[1]), body));
      }
      if (method === 'GET' && path === '/api/sessions') {
        requireRole(user, 'admin', 'teacher');
        return json(res, attendance.sessions(user));
      }
      const session = path.match(/^\/api\/sessions\/(\d+)$/);
      if (session && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
        const allowedRoles = method === 'DELETE' ? ['admin'] : ['admin', 'teacher'];
        requireRole(user, ...allowedRoles);
        const id = Number(session[1]);
        if (method === 'GET') return json(res, attendance.detail(user, id));
        const body = await readJson(req, method === 'DELETE' ? 16 * 1024 : undefined);
        user = auth.current(req);
        requireRole(user, ...allowedRoles);
        if (method === 'DELETE') {
          return json(res, attendance.cancel(user, id, body));
        }
        if ('photo' in body && body.photo !== null) body.photo = validPhoto(body.photo);
        return json(res, attendance.save(user, id, body));
      }
      if (path.startsWith('/api/admin/')) {
        requireRole(user, 'admin');
        const history = path.match(/^\/api\/admin\/sessions\/(\d+)\/history$/);
        if (method === 'GET' && history) return json(res, attendance.adminSessionHistory(user, Number(history[1])));
        const coverage = path.match(/^\/api\/admin\/sessions\/(\d+)\/coverage$/);
        if (method === 'PUT' && coverage) {
          const body = await readJson(req, 16 * 1024);
          user = auth.current(req);
          requireRole(user, 'admin');
          return json(res, attendance.setCoverage(user, Number(coverage[1]), body));
        }
        if (method === 'GET' && path === '/api/admin/setup') {
          return json(res, { sections: attendance.sections(), assignments: attendance.assignments(),
            teachers: auth.listAccounts('teacher'), cutoff: attendance.getCutoff(),
            coverageEligibility: readEligibility.all().map(row => ({
              ...row, active: Boolean(row.active), subjects: JSON.parse(row.subjects),
            })) });
        }
        if (method === 'PUT' && path === '/api/admin/coverage-eligibility') {
          const { teacherId, active, subjects, version } = await readJson(req, 16 * 1024);
          user = auth.current(req);
          requireRole(user, 'admin');
          if (!Number.isSafeInteger(teacherId) || !auth.listAccounts('teacher').some(account => account.id === teacherId)) {
            fail(400, 'Choose a teacher account.');
          }
          if (typeof active !== 'boolean' || !Number.isSafeInteger(version) || version < 0 ||
              !Array.isArray(subjects) || subjects.some(subject => typeof subject !== 'string')) {
            fail(400, 'Provide the coverage status, approved subjects, and current version.');
          }
          const available = new Map(attendance.assignments().map(({ subject }) => [subject.toLowerCase(), subject]));
          const keys = [...new Set(subjects.map(subject => subject.trim().toLowerCase()))];
          if (keys.some(subject => !available.has(subject)) || (active && !keys.length)) {
            fail(400, 'Choose approved subjects from teaching assignments before activating coverage.');
          }
          const saved = saveEligibility.get(Number(active), JSON.stringify(keys.map(key => available.get(key)).sort()),
            user.id, new Date().toISOString(), teacherId, version, version);
          if (!saved) fail(409, 'Coverage eligibility changed. Refresh the page before saving again.');
          return json(res, { version: saved.version });
        }
        const roster = path.match(/^\/api\/admin\/sections\/(\d+)\/roster$/);
        if (method === 'GET' && roster) return json(res, attendance.roster(Number(roster[1])));
        if (method === 'POST') {
          const body = await readJson(req, roster ? 14 * 1024 * 1024 : 16 * 1024);
          requireRole(auth.current(req), 'admin');
          switch (path) {
            case '/api/admin/sections': return json(res, attendance.addSection(body), 201);
            case '/api/admin/assignments': {
              if (!auth.listAccounts('teacher').some(account => account.id === body.teacherId)) fail(400, 'Choose a teacher account.');
              return json(res, attendance.assignTeacher(body), 201);
            }
            case '/api/admin/schedule': return json(res, attendance.schedule(body), 201);
            case '/api/admin/cutoff': return json(res, attendance.setCutoff(body.cutoff));
            case '/api/admin/excuses': return json(res, attendance.addExcuseRange(auth.current(req), body), 201);
            case '/api/admin/accounts': {
              if (body.role === 'student' && (!Number.isInteger(body.sectionId) ||
                  !attendance.roster(body.sectionId).some(student => student.id === body.studentId))) {
                fail(400, 'Choose a student from the roster.');
              }
              if (body.role !== 'student' && body.role !== 'teacher') fail(400, 'Choose teacher or student.');
              return json(res, await auth.createAccount({
                username: body.username,
                password: body.password,
                role: body.role,
                studentId: body.role === 'student' ? body.studentId : null,
              }, { beforeCommit: () => requireRole(auth.current(req), 'admin') }), 201);
            }
            default:
              if (roster) {
                if (!['xlsx', 'csv'].includes(body.format) || typeof body.contents !== 'string') fail(400, 'Upload an Excel or CSV roster.');
                let rows;
                try {
                  rows = parseRoster(Buffer.from(body.contents, 'base64'), body.format);
                } catch (error) {
                  fail(400, error.message);
                }
                return json(res, attendance.importRoster(Number(roster[1]), rows));
              }
          }
        }
      }
      fail(404, 'Action not found.');
    } catch (error) {
      if (!error.status) console.error(error);
      if (!res.headersSent && !res.destroyed) {
        json(res, { error: error.status ? error.message : 'An unexpected error occurred.' }, error.status ?? 500);
      }
    }
  });
  server.on('close', () => db.close());
  return { server, credentials };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = fileURLToPath(new URL('./.cce-data/', import.meta.url));
  mkdirSync(directory, { recursive: true });
  const loginFile = resolve(directory, 'demo-logins.json');
  const { server } = createApp({
    database: resolve(directory, 'attendance.sqlite'),
    seedStaffTeachers: true,
    demoPasswords: localDemoPasswords(loginFile),
    subjectContacts: JSON.parse(process.env.CCE_SUBJECT_CONTACTS ?? '{}') ?? {},
    holidays: (process.env.CCE_HOLIDAYS ?? '').split(',').map(date => date.trim()).filter(date => {
      const timestamp = Date.parse(date);
      return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(timestamp) &&
        new Date(timestamp).toISOString().slice(0, 10) === date;
    }),
  });
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, '127.0.0.1', () => {
    console.log(`CCE attendance is running at http://127.0.0.1:${server.address().port}`);
    console.log(`Local demo credentials: ${loginFile}`);
  });
}
