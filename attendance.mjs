const MARK_STATUSES = new Set(['present', 'absent', 'excused']);
const DEFAULT_CUTOFF = 75;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function requiredText(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(400, `${field} is required.`);
  return value.trim();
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
  return requiredText(value, 'Roll number');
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
  return requiredText(value, 'Period');
}

function sessionItem(row) {
  const { id, sectionId, sectionName, subject, teacherId, date, period, state } = row;
  return { id, sectionId, sectionName, subject, teacherId, date, period, state };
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
      draft_photo TEXT,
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
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (session_id, version)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS attendance_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cutoff REAL NOT NULL CHECK (cutoff BETWEEN 0 AND 100)
    ) STRICT;
  `);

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

  const sessionFields = `s.id, s.section_id AS sectionId, sec.name AS sectionName,
    a.subject, a.teacher_id AS teacherId, s.date, s.period, s.state`;
  const sessionTables = `
    FROM attendance_sessions s
    JOIN attendance_sections sec ON sec.id = s.section_id
    JOIN attendance_assignments a ON a.id = s.assignment_id
  `;
  const readSession = db.prepare(`
    SELECT ${sessionFields}, a.teacher_key AS teacherKey, s.version, s.draft_marks AS draftMarks,
      s.draft_photo AS photo, s.published_version AS publishedVersion
    ${sessionTables} WHERE s.id = ?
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
  const readHistory = db.prepare(`
    SELECT version, action, actor_id AS actorId, reason, marks, photo, created_at AS createdAt
    FROM attendance_revisions WHERE session_id = ? AND version <= ? ORDER BY version
  `);
  const updateSession = db.prepare(`
    UPDATE attendance_sessions
    SET state = ?, version = version + 1, draft_marks = ?, draft_photo = ?, published_version = ?
    WHERE id = ? AND version = ?
  `);
  const addRevision = db.prepare(`
    INSERT INTO attendance_revisions (session_id, version, action, actor_id, reason, marks, photo)
    VALUES (?, ?, ?, ?, ?, ?, ?)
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

  function applySessionUpdate(row, state, marks, photo, publishedVersion) {
    const result = updateSession.run(state, marks, photo, publishedVersion, row.id, row.version);
    if (result.changes !== 1) fail(409, 'The session version has changed.');
  }

  function sessionDetail(row) {
    return {
      ...sessionItem(row),
      version: row.version,
      roster: readSnapshot.all(row.id).map(student => ({ ...student })),
      marks: JSON.parse(row.draftMarks),
      photo: row.photo,
      history: readHistory.all(row.id, row.version)
        .map(entry => ({ ...entry, marks: JSON.parse(entry.marks) })),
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
      `).get(requiredText(name, 'Section name'));
      if (!section) fail(409, 'A section with this name already exists.');
      return { ...section };
    },

    assignTeacher(input) {
      const { sectionId, subject, teacherId } = input ?? {};
      const section = positiveId(sectionId, 'Section ID');
      const subjectName = requiredText(subject, 'Subject');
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
        return { rollNumber: roll, name: requiredText(row.name, 'Student name') };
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
      const { version, marks, photo, reason, publish = false } = input ?? {};
      return write(() => {
        const row = authorizedSession(user, id);
        requireCurrent(row, version);
        if (typeof publish !== 'boolean') fail(400, 'Publish must be a boolean.');
        const snapshot = readSnapshot.all(row.id);
        const nextMarks = marks === undefined ? JSON.parse(row.draftMarks) : normalizedMarks(marks, snapshot);
        const nextPhoto = photo === undefined ? row.photo : validatedPhoto(photo);
        const nextVersion = row.version + 1;
        const marksJson = JSON.stringify(nextMarks);
        if (publish) {
          if (!snapshot.length || nextMarks.length !== snapshot.length) {
            fail(400, 'Every student on the session roster must have a mark before publishing.');
          }
          const optionalReason = typeof reason === 'string' ? reason.trim() || null : reason;
          const auditReason = row.publishedVersion !== null || optionalReason != null
            ? requiredText(optionalReason, 'Publication reason') : null;
          addRevision.run(row.id, nextVersion, 'publish', user.id, auditReason, marksJson, nextPhoto);
        }
        applySessionUpdate(row, publish ? 'published' : 'in_review', marksJson, nextPhoto,
          publish ? nextVersion : row.publishedVersion);
        return sessionDetail(readSession.get(row.id));
      });
    },

    cancel(user, id, input) {
      if (user?.role !== 'admin') fail(403, 'Only an administrator can cancel a session.');
      const { version, reason } = input ?? {};
      return write(() => {
        const row = authorizedSession(user, id);
        requireCurrent(row, version);
        addRevision.run(row.id, row.version + 1, 'cancel', user.id,
          requiredText(reason, 'Cancellation reason'), row.draftMarks, row.photo);
        applySessionUpdate(row, 'cancelled', row.draftMarks, row.photo, row.publishedVersion);
        return sessionDetail(readSession.get(row.id));
      });
    },

    studentAttendance(studentId) {
      const student = positiveId(studentId, 'Student ID');
      if (!db.prepare('SELECT id FROM attendance_students WHERE id = ?').get(student)) {
        fail(404, 'Student not found.');
      }
      const records = db.prepare(`
        SELECT s.date, s.period, a.subject, mark.value ->> '$.status' AS status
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
      const pending = [];
      for (const { date, period, subject, status } of records) {
        const item = { date, period, subject };
        if (status === null) {
          pending.push(item);
          continue;
        }
        const key = subject.toLowerCase();
        if (!subjects.has(key)) subjects.set(key, { subject, attended: 0, held: 0 });
        const count = subjects.get(key);
        if (status === 'excused') continue;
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
        pending,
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
