import { createHash } from 'node:crypto';

const MARK_STATUSES = new Set(['present', 'absent', 'excused']);
const DEFAULT_CUTOFF = 85;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function requiredText(value, field, maxLength = 500) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) fail(400, `${field} is required.`);
  if (text.length > maxLength) fail(400, `${field} must be at most ${maxLength} characters.`);
  return text;
}

function positiveId(value, field) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 1) fail(400, `${field} must be a positive integer.`);
  return id;
}

function externalId(value) {
  if (Number.isSafeInteger(value) && value > 0) return value;
  return requiredText(value, 'Teacher ID');
}

function rollNumber(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return requiredText(value, 'Roll number', 64);
}

function sessionDate(value) {
  const date = requiredText(value, 'Date');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.valueOf()) ||
      parsed.toISOString().slice(0, 10) !== date) {
    fail(400, 'Date must be a valid YYYY-MM-DD date.');
  }
  return date;
}

function sessionPeriod(value) {
  if (typeof value === 'number') return positiveId(value, 'Period');
  const text = requiredText(value, 'Period', 32);
  if (text.includes(String.fromCharCode(1))) fail(400, 'Period contains an invalid character.');
  return text;
}

function sessionItem(row) {
  const { id, sectionId, sectionName, subject, teacherId, date, period, state, version } = row;
  return { id, sectionId, sectionName, subject, teacherId, date, period, state, version };
}

function normalizedMarks(marks, roster) {
  if (!Array.isArray(marks)) fail(400, 'Marks must be an array.');
  const studentIds = new Set(roster.map(student => student.id));
  const byStudent = new Map();
  for (const mark of marks) {
    const studentId = positiveId(mark?.studentId, 'Student ID');
    if (!studentIds.has(studentId)) fail(400, 'A marked student is outside the session roster.');
    if (!MARK_STATUSES.has(mark.status)) fail(400, 'Invalid attendance status.');
    if (byStudent.has(studentId)) fail(400, 'Each student may have only one mark.');
    byStudent.set(studentId, mark.status);
  }
  return roster.filter(student => byStudent.has(student.id)).map(({ id }) => ({
    studentId: id,
    status: byStudent.get(id),
  }));
}

function validatedPhoto(photo) {
  if (photo === null) return photo;
  if (typeof photo !== 'string' || !/^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,.+/is.test(photo)) {
    fail(400, 'Photo must be an image data URL or null.');
  }
  return photo;
}

function totals(attended, held) {
  return { attended, held, percent: held ? Math.round(attended * 10000 / held) / 100 : 0 };
}

export function createAttendance(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS attendance_sections (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_assignments (
      id INTEGER PRIMARY KEY,
      section_id INTEGER NOT NULL REFERENCES attendance_sections(id),
      subject TEXT NOT NULL COLLATE NOCASE,
      teacher_id ANY NOT NULL,
      teacher_key TEXT NOT NULL,
      UNIQUE (section_id, subject, teacher_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_students (
      id INTEGER PRIMARY KEY,
      section_id INTEGER NOT NULL REFERENCES attendance_sections(id),
      roll_number TEXT NOT NULL,
      name TEXT NOT NULL,
      UNIQUE (section_id, roll_number)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_photos (
      hash TEXT PRIMARY KEY,
      data TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_sessions (
      id INTEGER PRIMARY KEY,
      section_id INTEGER NOT NULL REFERENCES attendance_sections(id),
      assignment_id INTEGER NOT NULL REFERENCES attendance_assignments(id),
      date TEXT NOT NULL,
      period ANY NOT NULL,
      period_key TEXT NOT NULL COLLATE NOCASE,
      state TEXT NOT NULL DEFAULT 'awaiting_upload'
        CHECK (state IN ('awaiting_upload', 'in_review', 'published', 'cancelled')),
      version INTEGER NOT NULL DEFAULT 1,
      draft_marks TEXT NOT NULL DEFAULT '[]',
      draft_review TEXT NOT NULL DEFAULT '[]',
      draft_corners TEXT,
      draft_photo TEXT,
      draft_photo_hash TEXT REFERENCES attendance_photos(hash),
      published_version INTEGER,
      UNIQUE (section_id, date, period_key),
      FOREIGN KEY (id, published_version) REFERENCES attendance_revisions(session_id, version)
        DEFERRABLE INITIALLY DEFERRED
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_session_roster (
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id),
      student_id INTEGER NOT NULL REFERENCES attendance_students(id),
      roll_number TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (session_id, student_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS attendance_session_roster_student
      ON attendance_session_roster(student_id, session_id);

    CREATE TABLE IF NOT EXISTS attendance_revisions (
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id),
      version INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('publish', 'cancel')),
      actor_id ANY NOT NULL,
      reason TEXT,
      marks TEXT NOT NULL,
      photo TEXT,
      photo_hash TEXT REFERENCES attendance_photos(hash),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (session_id, version)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cutoff REAL NOT NULL CHECK (cutoff BETWEEN 0 AND 100)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_excuse_ranges (
      id INTEGER PRIMARY KEY,
      student_id INTEGER NOT NULL REFERENCES attendance_students(id),
      first_date TEXT NOT NULL,
      last_date TEXT NOT NULL CHECK (last_date >= first_date),
      actor_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT,
      UNIQUE (student_id, first_date, last_date)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_student_goals (
      student_id INTEGER NOT NULL REFERENCES attendance_students(id),
      subject_key TEXT NOT NULL,
      target INTEGER NOT NULL CHECK (target BETWEEN 1 AND 100),
      PRIMARY KEY (student_id, subject_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_student_inbox (
      student_id INTEGER PRIMARY KEY REFERENCES attendance_students(id),
      read_through TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_correction_requests (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'declined')),
      decision_reason TEXT,
      decided_by ANY,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      decided_at TEXT,
      FOREIGN KEY (session_id, student_id) REFERENCES attendance_session_roster(session_id, student_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS attendance_pending_correction
      ON attendance_correction_requests(session_id, student_id) WHERE state = 'pending';
  `);
  if (!db.prepare('PRAGMA table_info(attendance_excuse_ranges)').all().some(column => column.name === 'created_at')) {
    db.exec('ALTER TABLE attendance_excuse_ranges ADD COLUMN created_at TEXT');
  }
  const sessionColumns = db.prepare('PRAGMA table_info(attendance_sessions)').all().map(column => column.name);
  if (!sessionColumns.includes('draft_review')) {
    db.exec("ALTER TABLE attendance_sessions ADD COLUMN draft_review TEXT NOT NULL DEFAULT '[]'");
  }
  if (!sessionColumns.includes('draft_corners')) {
    db.exec('ALTER TABLE attendance_sessions ADD COLUMN draft_corners TEXT');
  }
  if (!sessionColumns.includes('draft_photo_hash')) {
    db.exec('ALTER TABLE attendance_sessions ADD COLUMN draft_photo_hash TEXT REFERENCES attendance_photos(hash)');
  }
  if (!db.prepare('PRAGMA table_info(attendance_revisions)').all().some(column => column.name === 'photo_hash')) {
    db.exec('ALTER TABLE attendance_revisions ADD COLUMN photo_hash TEXT REFERENCES attendance_photos(hash)');
  }
  db.exec(`UPDATE attendance_sessions SET period_key = char(1) || id
    WHERE state = 'cancelled' AND period_key <> char(1) || id`);

  // A reserved write lock keeps each validation, update, and audit insert together.
  function write(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  if (db.prepare('PRAGMA table_info(attendance_correction_requests)').all()
    .some(column => column.name === 'decided_by' && column.type === 'INTEGER')) {
    write(() => db.exec(`
      ALTER TABLE attendance_correction_requests RENAME COLUMN decided_by TO previous_decider;
      ALTER TABLE attendance_correction_requests ADD COLUMN decided_by ANY;
      UPDATE attendance_correction_requests SET decided_by = previous_decider;
      ALTER TABLE attendance_correction_requests DROP COLUMN previous_decider;
    `));
  }

  const sessionFields = `s.id, s.section_id AS sectionId, sec.name AS sectionName,
    a.subject, a.teacher_id AS teacherId, s.date, s.period, s.state, s.version`;
  const sessionTables = `
    FROM attendance_sessions s
    JOIN attendance_sections sec ON sec.id = s.section_id
    JOIN attendance_assignments a ON a.id = s.assignment_id
  `;
  const readSession = db.prepare(`
    SELECT ${sessionFields}, a.teacher_key AS teacherKey, s.draft_marks AS draftMarks,
      COALESCE(p.data, s.draft_photo) AS photo, s.draft_photo_hash AS photoHash,
      s.draft_review AS review, s.draft_corners AS corners,
      s.published_version AS publishedVersion
    ${sessionTables}
    LEFT JOIN attendance_photos p ON p.hash = s.draft_photo_hash
    WHERE s.id = ?
  `);
  const readSection = db.prepare('SELECT id FROM attendance_sections WHERE id = ?');
  const readRoster = db.prepare(`
    SELECT id, roll_number AS rollNumber, name FROM attendance_students
    WHERE section_id = ? ORDER BY id
  `);
  const readSnapshot = db.prepare(`
    SELECT student_id AS id, roll_number AS rollNumber, name FROM attendance_session_roster
    WHERE session_id = ? ORDER BY student_id
  `);
  const hasAccounts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'");
  const insertPhoto = db.prepare(`
    INSERT INTO attendance_photos (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING
  `);
  const deleteUnusedPhoto = db.prepare(`
    DELETE FROM attendance_photos WHERE hash = ?
      AND NOT EXISTS (SELECT 1 FROM attendance_sessions WHERE draft_photo_hash = attendance_photos.hash)
      AND NOT EXISTS (SELECT 1 FROM attendance_revisions WHERE photo_hash = attendance_photos.hash)
  `);
  const updateSession = db.prepare(`
    UPDATE attendance_sessions
    SET state = ?, version = version + 1, draft_marks = ?, draft_photo = NULL, draft_photo_hash = ?,
      draft_review = ?, draft_corners = ?, published_version = ?
    WHERE id = ? AND version = ?
  `);
  const addRevision = db.prepare(`
    INSERT INTO attendance_revisions (session_id, version, action, actor_id, reason, marks, photo, photo_hash)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
  `);
  const readPublication = db.prepare(`
    SELECT marks, photo, photo_hash AS photoHash FROM attendance_revisions WHERE session_id = ? AND version = ?
  `);
  const readRevisionPhoto = db.prepare(`
    SELECT COALESCE(p.data, r.photo) AS photo FROM attendance_revisions r
    LEFT JOIN attendance_photos p ON p.hash = r.photo_hash
    WHERE r.session_id = ? AND r.version = ?
  `);
  const requestFields = `c.id, c.session_id AS sessionId, c.student_id AS studentId, c.reason,
    c.state, c.decision_reason AS decisionReason, c.created_at AS createdAt,
    c.decided_at AS decidedAt, s.date, s.period, a.subject`;
  const requestTables = `FROM attendance_correction_requests c
    JOIN attendance_sessions s ON s.id = c.session_id
    JOIN attendance_assignments a ON a.id = s.assignment_id`;
  const hasExcuse = db.prepare(`
    SELECT id FROM attendance_excuse_ranges WHERE student_id = ? AND ? BETWEEN first_date AND last_date
  `);
  const resolveOpen = db.prepare(`
    UPDATE attendance_correction_requests
    SET state = ?, decision_reason = ?, decided_by = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE state = 'pending' AND session_id = ? AND (? IS NULL OR student_id = ?)
  `);

  function requireSection(id) {
    if (!readSection.get(id)) fail(404, 'Section not found.');
  }

  function requireStaff(user) {
    if (user?.role !== 'admin' && user?.role !== 'teacher') fail(403, 'Staff access is required.');
    if (user.role === 'teacher' && user.id == null) fail(403, 'Teacher access is required.');
  }

  function authorizedSession(user, id) {
    requireStaff(user);
    const row = readSession.get(positiveId(id, 'Session ID'));
    if (!row) fail(404, 'Session not found.');
    if (user.role === 'teacher' && row.teacherKey !== String(user.id)) {
      fail(403, 'This session belongs to another teacher.');
    }
    return row;
  }

  function requireCurrent(row, version) {
    if (row.version !== positiveId(version, 'Version')) fail(409, 'The session version has changed.');
    if (row.state === 'cancelled') fail(409, 'This session has been cancelled.');
  }

  function storePhoto(photo) {
    if (photo === null) return null;
    const hash = createHash('sha256').update(photo).digest('hex');
    insertPhoto.run(hash, photo);
    return hash;
  }

  function applySessionUpdate(row, state, marks, photoHash, publishedVersion, review = '[]', corners = row.corners) {
    const result = updateSession.run(state, marks, photoHash, review, corners, publishedVersion, row.id, row.version);
    if (result.changes !== 1) fail(409, 'The session version has changed.');
    if (row.photoHash !== null && row.photoHash !== photoHash) deleteUnusedPhoto.run(row.photoHash);
  }

  function sessionDetail(row) {
    const withAccounts = hasAccounts.get();
    const history = db.prepare(`
      SELECT r.version, r.action, r.actor_id AS actorId, ${withAccounts ? 'a.username' : 'NULL'} AS actorUsername,
        r.reason, r.marks, r.created_at AS createdAt
      FROM attendance_revisions r
      ${withAccounts ? 'LEFT JOIN accounts a ON a.id = r.actor_id' : ''}
      WHERE r.session_id = ? AND r.version <= ? ORDER BY r.version
    `).all(row.id, row.version).map(entry => ({ ...entry, marks: JSON.parse(entry.marks), photo: null }));
    // Correction evidence follows the publication even if a newer draft replaced the photo.
    const publication = history.findLast(entry => entry.action === 'publish' &&
      (row.state === 'cancelled' || entry.version === row.publishedVersion));
    if (publication) publication.photo = readRevisionPhoto.get(row.id, publication.version).photo;
    return {
      ...sessionItem(row),
      version: row.version,
      roster: readSnapshot.all(row.id).map(student => ({ ...student })),
      marks: JSON.parse(row.draftMarks),
      review: JSON.parse(row.review),
      photoCorners: row.corners === null ? null : JSON.parse(row.corners),
      photo: row.photo,
      history,
    };
  }

  function getCutoff() {
    return db.prepare('SELECT cutoff FROM attendance_settings WHERE id = 1').get()?.cutoff
      ?? DEFAULT_CUTOFF;
  }

  return {
    sections() {
      return db.prepare('SELECT id, name FROM attendance_sections ORDER BY name, id')
        .all().map(row => ({ ...row }));
    },

    addSection(input) {
      const { name } = input ?? {};
      const section = db.prepare(`
        INSERT INTO attendance_sections (name) VALUES (?)
        ON CONFLICT (name) DO NOTHING RETURNING id, name
      `).get(requiredText(name, 'Section name', 100));
      if (!section) fail(409, 'A section with this name already exists.');
      return { ...section };
    },

    assignTeacher(input) {
      const { sectionId, subject, teacherId } = input ?? {};
      const section = positiveId(sectionId, 'Section ID');
      const subjectName = requiredText(subject, 'Subject', 100);
      const teacher = externalId(teacherId);
      requireSection(section);
      const assignment = db.prepare(`
        INSERT INTO attendance_assignments (section_id, subject, teacher_id, teacher_key)
        VALUES (?, ?, ?, ?) ON CONFLICT (section_id, subject, teacher_key) DO NOTHING
        RETURNING id, section_id AS sectionId, subject, teacher_id AS teacherId
      `).get(section, subjectName, teacher, String(teacher));
      if (!assignment) fail(409, 'This teacher is already assigned to the subject and section.');
      return { ...assignment };
    },

    assignments() {
      return db.prepare(`
        SELECT a.id, a.section_id AS sectionId, s.name AS sectionName,
          a.subject, a.teacher_id AS teacherId
        FROM attendance_assignments a JOIN attendance_sections s ON s.id = a.section_id
        ORDER BY s.name, a.subject, a.id
      `).all().map(row => ({ ...row }));
    },

    importRoster(sectionId, rows) {
      const section = positiveId(sectionId, 'Section ID');
      if (!Array.isArray(rows)) fail(400, 'Roster rows must be an array.');
      const numbers = new Set();
      const students = Array.from(rows, row => {
        const roll = rollNumber(row?.rollNumber);
        if (numbers.has(roll)) fail(400, `Duplicate roll number ${roll}.`);
        numbers.add(roll);
        return { rollNumber: roll, name: requiredText(row.name, 'Student name', 150) };
      });
      return write(() => {
        requireSection(section);
        const upsert = db.prepare(`
          INSERT INTO attendance_students (section_id, roll_number, name) VALUES (?, ?, ?)
          ON CONFLICT (section_id, roll_number) DO UPDATE SET name = excluded.name
          RETURNING id, roll_number AS rollNumber, name
        `);
        return students.map(student => ({ ...upsert.get(section, student.rollNumber, student.name) }));
      });
    },

    roster(sectionId) {
      const section = positiveId(sectionId, 'Section ID');
      requireSection(section);
      return readRoster.all(section).map(student => ({ ...student }));
    },

    schedule(input) {
      const { assignmentId, date, period } = input ?? {};
      const assignment = positiveId(assignmentId, 'Assignment ID');
      const day = sessionDate(date);
      const time = sessionPeriod(period);
      const periodKey = String(time).replace(/^0+(?=\d+$)/, '');
      return write(() => {
        const assigned = db.prepare('SELECT section_id FROM attendance_assignments WHERE id = ?')
          .get(assignment);
        if (!assigned) fail(404, 'Assignment not found.');
        if (!db.prepare('SELECT 1 FROM attendance_students WHERE section_id = ? LIMIT 1').get(assigned.section_id)) {
          fail(409, 'Import the section roster before scheduling a class.');
        }
        const session = db.prepare(`
          INSERT INTO attendance_sessions (section_id, assignment_id, date, period, period_key)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (section_id, date, period_key) DO NOTHING
          RETURNING id
        `).get(assigned.section_id, assignment, day, time, periodKey);
        if (!session) fail(409, 'This section already has a session in that period.');
        db.prepare(`
          INSERT INTO attendance_session_roster (session_id, student_id, roll_number, name)
          SELECT ?, id, roll_number, name FROM attendance_students WHERE section_id = ?
        `).run(session.id, assigned.section_id);
        return sessionItem(readSession.get(session.id));
      });
    },

    sessions(user) {
      requireStaff(user);
      const query = `SELECT ${sessionFields} ${sessionTables}`;
      const order = 'ORDER BY s.date DESC, s.period, s.id';
      const rows = user.role === 'admin'
        ? db.prepare(`${query} ${order}`).all()
        : db.prepare(`${query} WHERE a.teacher_key = ? ${order}`).all(String(user.id));
      return rows.map(sessionItem);
    },

    detail(user, id) {
      return sessionDetail(authorizedSession(user, id));
    },

    save(user, id, input) {
      const { version, marks, photo, photoCorners, review, reason, publish = false } = input ?? {};
      return write(() => {
        const row = authorizedSession(user, id);
        requireCurrent(row, version);
        if (typeof publish !== 'boolean') fail(400, 'Publish must be a boolean.');
        const snapshot = readSnapshot.all(row.id);
        const nextMarks = marks === undefined ? JSON.parse(row.draftMarks) : normalizedMarks(marks, snapshot);
        const nextReview = review === undefined ? JSON.parse(row.review) : review;
        const rosterIds = new Set(snapshot.map(student => student.id));
        if (!Array.isArray(nextReview) || nextReview.some(id => !rosterIds.has(id)) ||
            new Set(nextReview).size !== nextReview.length) fail(400, 'Invalid review rows.');
        const nextPhoto = photo === undefined ? row.photo : validatedPhoto(photo);
        const samePhoto = nextPhoto === row.photo;
        let corners = samePhoto ? row.corners : null;
        if (photoCorners !== undefined) {
          if (photoCorners !== null && (!nextPhoto || !Array.isArray(photoCorners) || photoCorners.length !== 4 ||
              photoCorners.some(point => !point || ![point.x, point.y].every(value =>
                Number.isFinite(value) && value >= 0 && value <= 1_000_000)))) fail(400, 'Invalid photo corners.');
          corners = photoCorners === null ? null : JSON.stringify(photoCorners.map(({ x, y }) => ({ x, y })));
        }
        const nextVersion = row.version + 1;
        const marksJson = JSON.stringify(nextMarks);
        const photoHash = samePhoto && row.photoHash !== null ? row.photoHash : storePhoto(nextPhoto);
        if (publish) {
          if (nextReview.length) fail(409, 'Review all flagged rows before publishing.');
          if (!snapshot.length || nextMarks.length !== snapshot.length) {
            fail(400, 'Every student on the session roster must have a mark before publishing.');
          }
          const optionalReason = typeof reason === 'string' ? reason.trim() || null : reason;
          const auditReason = row.publishedVersion !== null || optionalReason != null
            ? requiredText(optionalReason, 'Publication reason', 1000) : null;
          addRevision.run(row.id, nextVersion, 'publish', user.id, auditReason, marksJson, photoHash);
          for (const mark of nextMarks) {
            if (mark.status === 'present') {
              resolveOpen.run('approved', 'The published mark was corrected to present.', user.id, row.id, mark.studentId, mark.studentId);
            } else if (mark.status === 'excused') {
              resolveOpen.run('declined', 'The published mark was updated to excused.', user.id, row.id, mark.studentId, mark.studentId);
            }
          }
        }
        applySessionUpdate(row, publish ? 'published' : 'in_review', marksJson, photoHash,
          publish ? nextVersion : row.publishedVersion, JSON.stringify(nextReview), corners);
        return sessionDetail(readSession.get(row.id));
      });
    },

    cancel(user, id, input) {
      if (user?.role !== 'admin') fail(403, 'Only an administrator can cancel a session.');
      const { version, reason } = input ?? {};
      return write(() => {
        const row = authorizedSession(user, id);
        requireCurrent(row, version);
        const explanation = requiredText(reason, 'Cancellation reason', 1000);
        const photoHash = row.photoHash ?? storePhoto(row.photo);
        addRevision.run(row.id, row.version + 1, 'cancel', user.id, explanation, row.draftMarks, photoHash);
        resolveOpen.run('declined', 'This class was cancelled.', user.id, row.id, null, null);
        applySessionUpdate(row, 'cancelled', row.draftMarks, photoHash, row.publishedVersion);
        db.prepare('UPDATE attendance_sessions SET period_key = char(1) || id WHERE id = ?').run(row.id);
        return sessionDetail(readSession.get(row.id));
      });
    },

    addExcuseRange(user, input) {
      if (user?.role !== 'admin') fail(403, 'Administrator access is required.');
      const { studentId, firstDate, lastDate, reason } = input ?? {};
      const student = positiveId(studentId, 'Student ID');
      const first = sessionDate(firstDate);
      const last = sessionDate(lastDate);
      const explanation = requiredText(reason, 'Reason', 1000);
      if (last < first) fail(400, 'The end date must be on or after the start date.');
      if (!db.prepare('SELECT id FROM attendance_students WHERE id = ?').get(student)) fail(404, 'Student not found.');
      return write(() => {
        const record = db.prepare(`
          INSERT INTO attendance_excuse_ranges (student_id, first_date, last_date, actor_id, reason, created_at)
          VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT DO NOTHING
          RETURNING id, student_id AS studentId, first_date AS firstDate, last_date AS lastDate, reason
        `).get(student, first, last, user.id, explanation);
        if (!record) fail(409, 'This date range is already recorded.');
        db.prepare(`
          UPDATE attendance_correction_requests
          SET state = 'declined', decision_reason = 'An approved absence covers this class.', decided_by = ?,
            decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE state = 'pending' AND student_id = ? AND session_id IN (
            SELECT id FROM attendance_sessions WHERE date BETWEEN ? AND ?
          )
        `).run(user.id, student, first, last);
        return { ...record };
      });
    },

    correctionRequests(user) {
      if (!user) fail(403, 'Sign in to view correction requests.');
      const order = 'ORDER BY c.id DESC';
      if (user.role === 'student') {
        return db.prepare(`SELECT ${requestFields} ${requestTables} WHERE c.student_id = ? ${order}`)
          .all(positiveId(user.studentId, 'Student ID'));
      }
      requireStaff(user);
      const where = user.role === 'teacher' ? 'WHERE a.teacher_key = ?' : '';
      const parameters = user.role === 'teacher' ? [String(user.id)] : [];
      return db.prepare(`SELECT ${requestFields}, sec.roll_number AS rollNumber, sec.name AS studentName
        ${requestTables} JOIN attendance_session_roster sec
          ON sec.session_id = c.session_id AND sec.student_id = c.student_id
        ${where} ${order}`).all(...parameters);
    },

    requestCorrection(user, input) {
      if (user?.role !== 'student') fail(403, 'Student access is required.');
      const student = positiveId(user.studentId, 'Student ID');
      const id = positiveId(input?.sessionId, 'Session ID');
      const reason = requiredText(input?.reason, 'Reason', 1000);
      return write(() => {
        const row = readSession.get(id);
        if (!row || row.state === 'cancelled' || row.publishedVersion === null) fail(404, 'Published absence not found.');
        const publication = readPublication.get(id, row.publishedVersion);
        const absent = JSON.parse(publication.marks).some(mark => mark.studentId === student && mark.status === 'absent');
        const excused = hasExcuse.get(student, row.date);
        if (!absent || excused) fail(404, 'Published absence not found.');
        const request = db.prepare(`
          INSERT INTO attendance_correction_requests (session_id, student_id, reason)
          VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id, state
        `).get(id, student, reason);
        if (!request) fail(409, 'A correction request is already pending for this class.');
        return { ...request };
      });
    },

    decideCorrection(user, id, input) {
      requireStaff(user);
      const requestId = positiveId(id, 'Request ID');
      const { decision, reason } = input ?? {};
      const explanation = requiredText(reason, 'Decision reason', 1000);
      if (decision !== 'approved' && decision !== 'declined') fail(400, 'Choose approve or decline.');
      return write(() => {
        const request = db.prepare('SELECT * FROM attendance_correction_requests WHERE id = ?').get(requestId);
        if (!request) fail(404, 'Correction request not found.');
        const row = authorizedSession(user, request.session_id);
        if (request.state !== 'pending') fail(409, 'This request has already been resolved.');
        if (decision === 'approved') {
          if (row.state !== 'published') fail(409, 'Finish the attendance draft before approving this request.');
          const publication = readPublication.get(row.id, row.publishedVersion);
          const current = JSON.parse(publication.marks);
          if (hasExcuse.get(request.student_id, row.date) ||
              current.find(mark => mark.studentId === request.student_id)?.status !== 'absent') {
            fail(409, 'This class no longer has an unexcused absence for this student.');
          }
          const marks = current.map(mark =>
            mark.studentId === request.student_id ? { ...mark, status: 'present' } : mark);
          const marksJson = JSON.stringify(marks);
          const photoHash = publication.photoHash ?? storePhoto(publication.photo);
          addRevision.run(row.id, row.version + 1, 'publish', user.id, explanation, marksJson, photoHash);
          applySessionUpdate(row, 'published', marksJson, photoHash, row.version + 1);
        }
        return db.prepare(`
          UPDATE attendance_correction_requests
          SET state = ?, decision_reason = ?, decided_by = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ? RETURNING id, state, decision_reason AS decisionReason
        `).get(decision, explanation, user.id, requestId);
      });
    },

    studentTools(studentId) {
      const student = positiveId(studentId, 'Student ID');
      const revisions = db.prepare(`
        SELECT s.id AS sessionId, s.date, s.period, a.subject, r.version, r.action, r.created_at AS publishedAt,
          mark.value ->> '$.status' AS status,
          CASE WHEN prior.version IS NOT NULL AND mark.value ->> '$.status' <> previous_mark.value ->> '$.status'
            AND NOT EXISTS (
              SELECT 1 FROM json_each(r.marks) other
              JOIN json_each(prior.marks) previous_other ON previous_other.value ->> '$.studentId' = other.value ->> '$.studentId'
              WHERE other.value ->> '$.studentId' <> roster.student_id
                AND other.value ->> '$.status' <> previous_other.value ->> '$.status'
            ) THEN r.reason END AS reason
        FROM attendance_session_roster roster
        JOIN attendance_sessions s ON s.id = roster.session_id
        JOIN attendance_assignments a ON a.id = s.assignment_id
        JOIN attendance_revisions r ON r.session_id = s.id
        LEFT JOIN json_each(r.marks) mark ON r.action = 'publish' AND mark.value ->> '$.studentId' = roster.student_id
        LEFT JOIN attendance_revisions prior ON prior.session_id = s.id AND prior.version = (
          SELECT MAX(p.version) FROM attendance_revisions p
          WHERE p.session_id = s.id AND p.version < r.version AND p.action = 'publish'
        )
        LEFT JOIN json_each(prior.marks) previous_mark ON previous_mark.value ->> '$.studentId' = roster.student_id
        WHERE roster.student_id = ?
        ORDER BY r.created_at, r.rowid
      `).all(student);
      const excuses = db.prepare(`
        SELECT id, first_date AS firstDate, last_date AS lastDate, reason, created_at AS createdAt
        FROM attendance_excuse_ranges WHERE student_id = ? ORDER BY id DESC
      `).all(student);
      const withAccounts = hasAccounts.get();
      const contacts = db.prepare(`
        SELECT assignment.subject, ${withAccounts ? 'account.username' : 'NULL'} AS username
        FROM attendance_assignments assignment
        JOIN attendance_students student ON student.section_id = assignment.section_id
        ${withAccounts ? "LEFT JOIN accounts account ON CAST(account.id AS TEXT) = assignment.teacher_key AND account.role = 'teacher'" : ''}
        WHERE student.id = ? ORDER BY assignment.subject, username
      `).all(student);
      const goals = db.prepare(`
        SELECT subject_key AS subjectKey, target FROM attendance_student_goals WHERE student_id = ?
      `).all(student);
      const readThrough = db.prepare('SELECT read_through FROM attendance_student_inbox WHERE student_id = ?')
        .get(student)?.read_through ?? null;
      return { revisions, excuses, contacts, goals, readThrough };
    },

    setStudentGoal(studentId, { subject, target } = {}) {
      const student = positiveId(studentId, 'Student ID');
      const key = requiredText(subject, 'Subject', 100).toLowerCase();
      const subjects = db.prepare(`
        SELECT a.subject FROM attendance_assignments a
        JOIN attendance_students st ON st.section_id = a.section_id WHERE st.id = ?
        UNION
        SELECT a.subject FROM attendance_session_roster roster
        JOIN attendance_sessions s ON s.id = roster.session_id
        JOIN attendance_assignments a ON a.id = s.assignment_id WHERE roster.student_id = ?
      `).all(student, student);
      if (!subjects.some(item => item.subject.toLowerCase() === key)) fail(404, 'Subject not found.');
      if (target === null) {
        db.prepare('DELETE FROM attendance_student_goals WHERE student_id = ? AND subject_key = ?').run(student, key);
      } else {
        if (!Number.isInteger(target) || target < 1 || target > 100) fail(400, 'Enter a whole percentage from 1 to 100.');
        db.prepare(`
          INSERT INTO attendance_student_goals (student_id, subject_key, target) VALUES (?, ?, ?)
          ON CONFLICT (student_id, subject_key) DO UPDATE SET target = excluded.target
        `).run(student, key, target);
      }
      return { subjectKey: key, target };
    },

    markStudentInboxRead(studentId, through) {
      const student = positiveId(studentId, 'Student ID');
      const timestamp = typeof through === 'string' ? Date.parse(through) : NaN;
      if (!Number.isFinite(timestamp) || timestamp > Date.now() + 5_000 || new Date(timestamp).toISOString() !== through) {
        fail(400, 'Invalid inbox date.');
      }
      return db.prepare(`
        INSERT INTO attendance_student_inbox (student_id, read_through) VALUES (?, ?)
        ON CONFLICT (student_id) DO UPDATE SET read_through = MAX(read_through, excluded.read_through)
        RETURNING read_through AS readThrough
      `).get(student, through);
    },

    studentAttendance(studentId) {
      const student = positiveId(studentId, 'Student ID');
      const profile = db.prepare('SELECT section_id AS sectionId FROM attendance_students WHERE id = ?').get(student);
      if (!profile) fail(404, 'Student not found.');
      const assignedSubjects = db.prepare(`
        SELECT DISTINCT subject FROM attendance_assignments WHERE section_id = ? ORDER BY subject
      `).all(profile.sectionId).map(({ subject }) => subject);
      const records = db.prepare(`
        SELECT s.id AS sessionId, s.date, s.period, a.subject, r.created_at AS publishedAt, CASE
          WHEN mark.value ->> '$.status' = 'absent' AND EXISTS (
            SELECT 1 FROM attendance_excuse_ranges e
            WHERE e.student_id = roster.student_id AND s.date BETWEEN e.first_date AND e.last_date
          ) THEN 'excused'
          ELSE mark.value ->> '$.status'
        END AS status
        FROM attendance_session_roster roster
        JOIN attendance_sessions s ON s.id = roster.session_id
        JOIN attendance_assignments a ON a.id = s.assignment_id
        LEFT JOIN attendance_revisions r ON r.session_id = s.id AND r.version = s.published_version
        LEFT JOIN json_each(r.marks) mark ON mark.value ->> '$.studentId' = roster.student_id
        WHERE roster.student_id = ? AND s.state <> 'cancelled'
        ORDER BY s.date DESC, s.period, s.id
      `).all(student);

      let attended = 0;
      let held = 0;
      const subjects = new Map();
      const missed = [];
      const excused = [];
      const pending = [];
      const history = [];
      for (const { sessionId, date, period, subject, status, publishedAt } of records) {
        const item = { sessionId, date, period, subject };
        history.push({ ...item, status: status ?? 'pending', publishedAt: status === null ? null : publishedAt });
        if (status === null) {
          pending.push(item);
          continue;
        }
        const key = subject.toLowerCase();
        if (!subjects.has(key)) subjects.set(key, { subject, attended: 0, held: 0 });
        const count = subjects.get(key);
        if (status === 'excused') {
          excused.push(item);
          continue;
        }
        held++;
        count.held++;
        if (status === 'present') {
          attended++;
          count.attended++;
        } else {
          missed.push(item);
        }
      }
      return {
        overall: totals(attended, held),
        subjects: Array.from(subjects.values(), count => ({
          subject: count.subject, ...totals(count.attended, count.held),
        })).sort((first, second) => first.subject.localeCompare(second.subject)),
        missed,
        excused,
        pending,
        assignedSubjects,
        history,
        cutoff: getCutoff(),
      };
    },

    setCutoff(value) {
      const cutoff = typeof value === 'string' && value.trim() ? Number(value) : value;
      if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > 100) {
        fail(400, 'Cutoff must be a number from 0 to 100.');
      }
      db.prepare(`
        INSERT INTO attendance_settings (id, cutoff) VALUES (1, ?)
        ON CONFLICT (id) DO UPDATE SET cutoff = excluded.cutoff
      `).run(cutoff);
      return cutoff;
    },

    getCutoff,
  };
}
