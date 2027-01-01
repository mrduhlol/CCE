import { createHash } from 'node:crypto';

const MARK_STATUSES = new Set(['present', 'absent', 'excused']);
const DEFAULT_CUTOFF = 85;
const MINIMUM_ATTENDANCE = 75;
const ANNOTATION_FLAGS = new Set(['late', 'left_early', 'verify', null]);
const FOLLOW_UP_STATUSES = new Set(['needs_discussion', 'spoke', 'adviser', 'completed']);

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
  return { id, sectionId, sectionName, subject, teacherId, date, period, state, version,
    ...(row.coverTeacherId == null ? {} : {
      coverTeacherId: row.coverTeacherId, coverageLocked: Boolean(row.coverageLocked),
    }) };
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

function optionalNote(value = '', maxLength) {
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    fail(400, `Note must be text of at most ${maxLength} characters.`);
  }
  return value.trim();
}

function normalizedAnnotations(annotations, rosterIds) {
  if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
    fail(400, 'Annotations must be an object keyed by student ID.');
  }
  const result = {};
  for (const [key, entry] of Object.entries(annotations)) {
    const id = positiveId(key, 'Student ID');
    if (key !== String(id) || !rosterIds.has(id)) fail(400, 'Invalid student in session annotations.');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(400, 'Invalid annotation.');
    const { flag = null } = entry;
    if (!ANNOTATION_FLAGS.has(flag)) fail(400, 'Invalid annotation flag.');
    const note = optionalNote(entry.note, 300);
    if (flag || note) result[id] = { flag, note };
  }
  return result;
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

function reportDates({ from, to }) {
  const first = from === undefined ? null : sessionDate(from);
  const last = to === undefined ? null : sessionDate(to);
  if (first && last && first > last) fail(400, 'The end date must be on or after the start date.');
  return { first, last };
}

function neededClasses(attended, held, target) {
  const deficit = target * held - 100 * attended;
  if (deficit <= 1e-9) return 0;
  // A missed class makes an exact 100% unreachable.
  return target === 100 ? null : Math.ceil((deficit - 1e-9) / (100 - target));
}

function newStanding() {
  return { attended: 0, held: 0, excused: 0, consecutiveAbsences: 0, recentMarks: [] };
}

function recordMark(standing, status) {
  if (status === 'excused') {
    standing.excused++;
    return;
  }
  standing.held++;
  if (status === 'present') {
    standing.attended++;
    standing.consecutiveAbsences = 0;
  } else {
    standing.consecutiveAbsences++;
  }
  standing.recentMarks.push(status);
  if (standing.recentMarks.length > 5) standing.recentMarks.shift();
}

// Both queries stream rows by date. Buffer only one day to order periods like P2 and P10.
function* chronologicalMarks(records) {
  const periods = new Intl.Collator(undefined, { numeric: true });
  const compare = (a, b) => periods.compare(a.period, b.period) || a.sessionId - b.sessionId;
  let day = [];
  for (const record of records) {
    if (day.length && day[0].date !== record.date) {
      yield* day.sort(compare);
      day = [];
    }
    day.push(record);
  }
  yield* day.sort(compare);
}

function legacyCorrectionOutcome({ state, decisionReason }) {
  if (state === 'pending') return null;
  if (decisionReason === 'The published mark was corrected to present.') return 'register_corrected';
  if (/approved absence|updated to excused/i.test(decisionReason)) return 'excused';
  if (decisionReason === 'This class was cancelled.') return 'cancelled';
  return state === 'approved' ? 'teacher_approved' : 'teacher_declined';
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
      draft_annotations TEXT NOT NULL DEFAULT '{}',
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
    CREATE INDEX IF NOT EXISTS attendance_sessions_assignment_date
      ON attendance_sessions(assignment_id, date, period, id);

    CREATE TABLE IF NOT EXISTS attendance_revisions (
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id),
      version INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('publish', 'cancel')),
      actor_id ANY NOT NULL,
      reason TEXT,
      marks TEXT NOT NULL,
      annotations TEXT NOT NULL DEFAULT '{}',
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
    CREATE TABLE IF NOT EXISTS attendance_teacher_followups (
      assignment_id INTEGER NOT NULL REFERENCES attendance_assignments(id),
      student_id INTEGER NOT NULL REFERENCES attendance_students(id),
      teacher_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('needs_discussion', 'spoke', 'adviser', 'completed')),
      note TEXT NOT NULL DEFAULT '',
      reminder_date TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (assignment_id, student_id, teacher_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_correction_requests (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'declined')),
      outcome_kind TEXT,
      decision_reason TEXT,
      decided_by ANY,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      decided_at TEXT,
      FOREIGN KEY (session_id, student_id) REFERENCES attendance_session_roster(session_id, student_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS attendance_pending_correction
      ON attendance_correction_requests(session_id, student_id) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS attendance_mail_messages (
      id INTEGER PRIMARY KEY,
      sender_id ANY NOT NULL,
      sender_name TEXT NOT NULL,
      recipient_key TEXT,
      recipient_name TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attendance_mail_reads (
      message_id INTEGER NOT NULL REFERENCES attendance_mail_messages(id) ON DELETE CASCADE,
      teacher_key TEXT NOT NULL,
      read_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (message_id, teacher_key)
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(attendance_excuse_ranges)').all().some(column => column.name === 'created_at')) {
    db.exec('ALTER TABLE attendance_excuse_ranges ADD COLUMN created_at TEXT');
  }
  const sessionColumns = db.prepare('PRAGMA table_info(attendance_sessions)').all().map(column => column.name);
  if (!sessionColumns.includes('draft_annotations')) {
    db.exec("ALTER TABLE attendance_sessions ADD COLUMN draft_annotations TEXT NOT NULL DEFAULT '{}'");
  }
  if (!sessionColumns.includes('draft_review')) {
    db.exec("ALTER TABLE attendance_sessions ADD COLUMN draft_review TEXT NOT NULL DEFAULT '[]'");
  }
  if (!sessionColumns.includes('draft_corners')) {
    db.exec('ALTER TABLE attendance_sessions ADD COLUMN draft_corners TEXT');
  }
  if (!sessionColumns.includes('draft_photo_hash')) {
    db.exec('ALTER TABLE attendance_sessions ADD COLUMN draft_photo_hash TEXT REFERENCES attendance_photos(hash)');
  }
  const revisionColumns = db.prepare('PRAGMA table_info(attendance_revisions)').all().map(column => column.name);
  if (!revisionColumns.includes('annotations')) {
    db.exec("ALTER TABLE attendance_revisions ADD COLUMN annotations TEXT NOT NULL DEFAULT '{}'");
  }
  if (!revisionColumns.includes('photo_hash')) {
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

  const correctionColumns = db.prepare('PRAGMA table_info(attendance_correction_requests)').all();
  if (!correctionColumns.some(column => column.name === 'outcome_kind')) {
    db.exec('ALTER TABLE attendance_correction_requests ADD COLUMN outcome_kind TEXT');
  }
  if (correctionColumns.some(column => column.name === 'decided_by' && column.type === 'INTEGER')) {
    write(() => db.exec(`
      ALTER TABLE attendance_correction_requests RENAME COLUMN decided_by TO previous_decider;
      ALTER TABLE attendance_correction_requests ADD COLUMN decided_by ANY;
      UPDATE attendance_correction_requests SET decided_by = previous_decider;
      ALTER TABLE attendance_correction_requests DROP COLUMN previous_decider;
    `));
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS attendance_coverage_events (
      session_id INTEGER NOT NULL REFERENCES attendance_sessions(id),
      version INTEGER NOT NULL,
      teacher_id INTEGER NOT NULL,
      admin_id INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('assign', 'revoke')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, version)
    ) STRICT
  `);
  const sessionFields = `s.id, s.section_id AS sectionId, sec.name AS sectionName,
    a.subject, a.teacher_id AS teacherId, s.date, s.period, s.state, s.version,
    CASE WHEN c.action = 'assign' THEN c.teacher_id END AS coverTeacherId,
    s.published_version IS NOT NULL AS coverageLocked`;
  const sessionTables = `
    FROM attendance_sessions s
    JOIN attendance_sections sec ON sec.id = s.section_id
    JOIN attendance_assignments a ON a.id = s.assignment_id
    LEFT JOIN attendance_coverage_events c ON c.session_id = s.id
      AND c.version = (SELECT MAX(version) FROM attendance_coverage_events WHERE session_id = s.id)
  `;
  const readSession = db.prepare(`
    SELECT ${sessionFields}, a.teacher_key AS teacherKey, s.period_key AS periodKey, s.draft_marks AS draftMarks,
      COALESCE(p.data, s.draft_photo) AS photo, s.draft_photo_hash AS photoHash,
      s.draft_review AS review, s.draft_corners AS corners, s.draft_annotations AS draftAnnotations,
      s.published_version AS publishedVersion
    ${sessionTables}
    LEFT JOIN attendance_photos p ON p.hash = s.draft_photo_hash
    WHERE s.id = ?
  `);
  const readSection = db.prepare('SELECT id FROM attendance_sections WHERE id = ?');
  const assignmentQuery = `
    SELECT a.id, a.section_id AS sectionId, sec.name AS sectionName, a.subject, a.teacher_id AS teacherId
    FROM attendance_assignments a JOIN attendance_sections sec ON sec.id = a.section_id
  `;
  const assignmentStudents = `
    SELECT id FROM attendance_students WHERE section_id = ?
    UNION
    SELECT roster.student_id FROM attendance_session_roster roster
    JOIN attendance_sessions s ON s.id = roster.session_id WHERE s.assignment_id = ?
  `;
  // A draft can coexist with a publication. Only the publication supplies counted marks.
  const publishedMarks = `
    LEFT JOIN attendance_revisions r ON r.session_id = s.id AND r.version = s.published_version
      AND s.state <> 'cancelled'
    LEFT JOIN json_each(r.marks) mark`;
  const effectiveStatus = `CASE
    WHEN mark.value ->> '$.status' = 'absent' AND EXISTS (
      SELECT 1 FROM attendance_excuse_ranges e
      WHERE e.student_id = mark.value ->> '$.studentId' AND s.date BETWEEN e.first_date AND e.last_date
    ) THEN 'excused'
    ELSE mark.value ->> '$.status'
  END`;
  const studentRecords = `
    SELECT s.id AS sessionId, s.date, s.period, a.subject, r.created_at AS publishedAt, ${effectiveStatus} AS status
    FROM attendance_session_roster roster
    JOIN attendance_sessions s ON s.id = roster.session_id
    JOIN attendance_assignments a ON a.id = s.assignment_id
    ${publishedMarks} ON mark.value ->> '$.studentId' = roster.student_id
    WHERE roster.student_id = ? AND s.state <> 'cancelled'
  `;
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
      draft_review = ?, draft_corners = ?, draft_annotations = ?, published_version = ?
    WHERE id = ? AND version = ?
  `);
  const addRevision = db.prepare(`
    INSERT INTO attendance_revisions (session_id, version, action, actor_id, reason, marks, photo_hash, annotations)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const readPublication = db.prepare(`
    SELECT marks, photo, photo_hash AS photoHash, annotations FROM attendance_revisions WHERE session_id = ? AND version = ?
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
    SET state = ?, outcome_kind = ?, decision_reason = ?, decided_by = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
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

  function registerSession(user, id) {
    requireStaff(user);
    const row = readSession.get(positiveId(id, 'Session ID'));
    if (!row) fail(404, 'Session not found.');
    if (user.role === 'teacher' && row.teacherKey !== String(user.id) &&
        (row.coverTeacherId !== user.id || row.state === 'cancelled' || row.publishedVersion !== null)) {
      fail(403, 'This session belongs to another teacher.');
    }
    return row;
  }

  function authorizedAssignment(user, id) {
    requireStaff(user);
    const assignment = db.prepare(`${assignmentQuery} WHERE a.id = ?`).get(positiveId(id, 'Assignment ID'));
    if (!assignment) fail(404, 'Assignment not found.');
    if (user.role === 'teacher' && String(assignment.teacherId) !== String(user.id)) {
      fail(403, 'This assignment belongs to another teacher.');
    }
    return { ...assignment };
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

  function applySessionUpdate(row, state, marks, photoHash, publishedVersion,
    { review = '[]', corners = row.corners, annotations = row.draftAnnotations } = {}) {
    const result = updateSession.run(state, marks, photoHash, review, corners, annotations, publishedVersion, row.id, row.version);
    if (result.changes !== 1) fail(409, 'The session version has changed.');
    if (row.photoHash !== null && row.photoHash !== photoHash) deleteUnusedPhoto.run(row.photoHash);
  }

  function sessionDetail(row) {
    const withAccounts = hasAccounts.get();
    const history = db.prepare(`
      SELECT r.version, r.action, r.actor_id AS actorId, ${withAccounts ? 'a.username' : 'NULL'} AS actorUsername,
        r.reason, r.marks, r.annotations, r.created_at AS createdAt
      FROM attendance_revisions r
      ${withAccounts ? 'LEFT JOIN accounts a ON a.id = r.actor_id' : ''}
      WHERE r.session_id = ? AND r.version <= ? ORDER BY r.version
    `).all(row.id, row.version).map(entry => ({
      ...entry, marks: JSON.parse(entry.marks), annotations: JSON.parse(entry.annotations), photo: null,
    }));
    // Correction evidence follows the publication even if a newer draft replaced the photo.
    const publication = history.findLast(entry => entry.action === 'publish' &&
      (row.state === 'cancelled' || entry.version === row.publishedVersion));
    if (publication) publication.photo = readRevisionPhoto.get(row.id, publication.version).photo;
    return {
      ...sessionItem(row),
      version: row.version,
      roster: readSnapshot.all(row.id).map(student => ({ ...student })),
      marks: JSON.parse(row.draftMarks),
      annotations: JSON.parse(row.draftAnnotations),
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

  function decideCorrectionBatch(user, input) {
    requireStaff(user);
    const { requestIds, decision, reason } = input ?? {};
    if (!Array.isArray(requestIds) || !requestIds.length || requestIds.length > 100 ||
        requestIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(requestIds).size !== requestIds.length) {
      fail(400, 'Choose between 1 and 100 unique correction request IDs.');
    }
    const explanation = requiredText(reason, 'Decision reason', 1000);
    if (decision !== 'approved' && decision !== 'declined') fail(400, 'Choose approve or decline.');
    return write(() => {
      const readRequest = db.prepare(`
        SELECT id, session_id AS sessionId, student_id AS studentId, state
        FROM attendance_correction_requests WHERE id = ?
      `);
      const requests = requestIds.map(id => readRequest.get(id));
      if (requests.some(request => !request)) fail(404, 'Correction request not found.');
      const { sessionId } = requests[0];
      if (requests.some(request => request.sessionId !== sessionId)) fail(400, 'Choose requests for one session.');
      const row = authorizedSession(user, sessionId);
      if (requests.some(request => request.state !== 'pending')) fail(409, 'This request has already been resolved.');
      if (decision === 'approved') {
        if (row.state !== 'published') fail(409, 'Finish the attendance draft before approving this request.');
        const publication = readPublication.get(sessionId, row.publishedVersion);
        const marks = JSON.parse(publication.marks);
        const targets = new Set(requests.map(request => request.studentId));
        const absent = new Set(marks.filter(mark => mark.status === 'absent').map(mark => mark.studentId));
        for (const studentId of targets) {
          if (!absent.has(studentId) || hasExcuse.get(studentId, row.date)) {
            fail(409, 'This class no longer has an unexcused absence for this student.');
          }
        }
        for (const mark of marks) {
          if (targets.has(mark.studentId)) mark.status = 'present';
        }
        const marksJson = JSON.stringify(marks);
        const photoHash = publication.photoHash ?? storePhoto(publication.photo);
        addRevision.run(sessionId, row.version + 1, 'publish', user.id, explanation, marksJson, photoHash, publication.annotations);
        applySessionUpdate(row, 'published', marksJson, photoHash, row.version + 1, { annotations: publication.annotations });
      }
      const decide = db.prepare(`
        UPDATE attendance_correction_requests
        SET state = ?, outcome_kind = ?, decision_reason = ?, decided_by = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? RETURNING id, state, decision_reason AS decisionReason
      `);
      const decided = requestIds.map(id => decide.get(decision, `teacher_${decision}`, explanation, user.id, id));
      return { sessionId, decided };
    });
  }

  function classReport(user, assignment, { first, last }, cutoff, overview = false) {
    const roster = db.prepare(`
      SELECT st.id AS studentId, st.roll_number AS rollNumber, st.name,
        f.status, f.note, f.reminder_date AS reminderDate, f.updated_at AS updatedAt
      FROM attendance_students st
      LEFT JOIN attendance_teacher_followups f
        ON f.assignment_id = ? AND f.student_id = st.id AND f.teacher_key = ?
      WHERE st.id IN (${assignmentStudents})
    `).all(assignment.id, String(user.id), assignment.sectionId, assignment.id);
    const byStudent = new Map();
    for (const { studentId, rollNumber, name, status, note, reminderDate, updatedAt } of roster) {
      byStudent.set(studentId, {
        studentId, rollNumber, name, ...newStanding(),
        followUp: status ? { status, note, reminderDate, updatedAt } : null,
      });
    }

    const records = db.prepare(`
      SELECT s.id AS sessionId, s.date, s.period, s.state, s.version, r.version AS publication,
        mark.value ->> '$.studentId' AS studentId, ${effectiveStatus} AS status
      FROM attendance_sessions s ${publishedMarks}
      WHERE s.assignment_id = ? AND (? IS NULL OR s.date >= ?) AND (? IS NULL OR s.date <= ?)
      ORDER BY s.date, s.id
    `).iterate(assignment.id, first, first, last, last);
    const sessions = [];
    let publishedCount = 0;
    let cancelledCount = 0;
    let attended = 0;
    let held = 0;
    for (const { sessionId: id, date, period, state, version, publication, studentId, status } of chronologicalMarks(records)) {
      let session = sessions.at(-1);
      if (session?.id !== id) {
        session = { id, date, period, state, version, presentCount: 0, absentCount: 0, excusedCount: 0, heldCount: 0 };
        if (!overview) session.marks = {};
        sessions.push(session);
        if (state === 'cancelled') cancelledCount++;
        else if (publication !== null) publishedCount++;
      }
      if (status === null) continue;
      if (!overview) session.marks[studentId] = status;
      recordMark(byStudent.get(studentId), status);
      if (status === 'excused') {
        session.excusedCount++;
        continue;
      }
      held++;
      session.heldCount++;
      if (status === 'present') {
        attended++;
        session.presentCount++;
      } else {
        session.absentCount++;
      }
    }
    for (const session of sessions) {
      session.percent = totals(session.presentCount, session.heldCount).percent;
    }
    const students = Array.from(byStudent.values(), student => {
      const { attended, held } = student;
      const neededForMinimum = neededClasses(attended, held, MINIMUM_ATTENDANCE);
      const neededForCutoff = neededClasses(attended, held, cutoff);
      return {
        ...student, absent: held - attended, percent: totals(attended, held).percent,
        belowCutoff: neededForCutoff !== 0, belowMinimum: neededForMinimum !== 0,
        neededForMinimum, neededForCutoff,
      };
    });
    const summary = {
      scheduledCount: sessions.length, publishedCount,
      pendingCount: sessions.length - publishedCount - cancelledCount, cancelledCount,
      ...totals(attended, held),
      belowCutoffCount: students.filter(student => student.belowCutoff).length,
      belowMinimumCount: students.filter(student => student.belowMinimum).length,
    };
    if (overview) {
      const { id: assignmentId, sectionId, sectionName, subject } = assignment;
      return {
        assignmentId, sectionId, sectionName, subject, studentCount: students.length, ...summary,
        lowAttendanceSessions: sessions.filter(s => neededClasses(s.presentCount, s.heldCount, cutoff) !== 0),
      };
    }
    const rolls = new Intl.Collator(undefined, { numeric: true });
    students.sort((a, b) => rolls.compare(a.rollNumber, b.rollNumber) || a.studentId - b.studentId);
    return { assignment, cutoff, minimumAttendance: MINIMUM_ATTENDANCE, sessions, students, summary };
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
      return db.prepare(`${assignmentQuery} ORDER BY sec.name, a.subject, a.id`).all().map(row => ({ ...row }));
    },

    teacherClasses(user, range = {}) {
      requireStaff(user);
      const dates = reportDates(range);
      const cutoff = getCutoff();
      const where = user.role === 'teacher' ? 'WHERE a.teacher_key = ?' : '';
      const parameters = user.role === 'teacher' ? [String(user.id)] : [];
      const assignments = db.prepare(`${assignmentQuery} ${where} ORDER BY sec.name, a.subject, a.id`).all(...parameters);
      return {
        cutoff, minimumAttendance: MINIMUM_ATTENDANCE,
        classes: assignments.map(assignment => classReport(user, assignment, dates, cutoff, true)),
      };
    },

    teacherClassReport(user, assignmentId, range = {}) {
      const assignment = authorizedAssignment(user, assignmentId);
      return classReport(user, assignment, reportDates(range), getCutoff());
    },

    setTeacherFollowUp(user, input) {
      if (user?.role !== 'teacher' || user.id == null) fail(403, 'Teacher access is required.');
      const { assignmentId, studentId, status, note, reminderDate } = input ?? {};
      const student = positiveId(studentId, 'Student ID');
      if (status !== null && !FOLLOW_UP_STATUSES.has(status)) fail(400, 'Choose a valid follow-up status.');
      const text = optionalNote(note, 500);
      const reminder = reminderDate == null ? null : sessionDate(reminderDate);
      return write(() => {
        const assignment = authorizedAssignment(user, assignmentId);
        if (!db.prepare(`SELECT 1 WHERE ? IN (${assignmentStudents})`).get(student, assignment.sectionId, assignment.id)) {
          fail(400, 'This student is outside the assignment roster.');
        }
        const key = [assignment.id, student, String(user.id)];
        if (status === null) {
          db.prepare(`DELETE FROM attendance_teacher_followups
            WHERE assignment_id = ? AND student_id = ? AND teacher_key = ?`).run(...key);
          return { assignmentId: assignment.id, studentId: student, status: null };
        }
        return db.prepare(`
          INSERT INTO attendance_teacher_followups (assignment_id, student_id, teacher_key, status, note, reminder_date)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (assignment_id, student_id, teacher_key) DO UPDATE SET
            status = excluded.status, note = excluded.note, reminder_date = excluded.reminder_date,
            updated_at = excluded.updated_at
          RETURNING assignment_id AS assignmentId, student_id AS studentId, status, note,
            reminder_date AS reminderDate, updated_at AS updatedAt
        `).get(...key, status, text, reminder);
      });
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
        const assigned = db.prepare('SELECT section_id, teacher_key FROM attendance_assignments WHERE id = ?')
          .get(assignment);
        if (!assigned) fail(404, 'Assignment not found.');
        if (!db.prepare('SELECT 1 FROM attendance_students WHERE section_id = ? LIMIT 1').get(assigned.section_id)) {
          fail(409, 'Import the section roster before scheduling a class.');
        }
        const clash = db.prepare(`
          SELECT 1 ${sessionTables}
          WHERE s.date = ? AND s.period_key = ? AND s.state <> 'cancelled'
            AND s.section_id <> ? AND (a.teacher_key = ? OR
              (c.action = 'assign' AND CAST(c.teacher_id AS TEXT) = ?)) LIMIT 1
        `).get(day, periodKey, assigned.section_id, assigned.teacher_key, assigned.teacher_key);
        if (clash) fail(409, 'This teacher already has a class in another section in that period.');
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
        : db.prepare(`${query} WHERE a.teacher_key = ? OR
          (c.action = 'assign' AND c.teacher_id = ? AND s.state <> 'cancelled' AND s.published_version IS NULL)
          ${order}`).all(String(user.id), user.id);
      return rows.map(sessionItem);
    },

    detail(user, id) {
      return sessionDetail(registerSession(user, id));
    },

    setCoverage(user, id, { version, teacherId } = {}) {
      if (user?.role !== 'admin') fail(403, 'Administrator access is required.');
      return write(() => {
        const row = authorizedSession(user, id);
        requireCurrent(row, version);
        if (row.publishedVersion !== null) fail(409, 'Coverage is locked after publication.');
        const revoking = teacherId === null;
        if (revoking) {
          if (row.coverTeacherId == null) fail(409, 'No substitute is assigned.');
        } else {
          const teacher = positiveId(teacherId, 'Teacher ID');
          if (row.state !== 'awaiting_upload' || row.coverTeacherId != null) {
            fail(409, 'Assign coverage before attendance entry begins.');
          }
          if (String(teacher) === row.teacherKey) fail(400, 'Choose a different teacher.');
          const eligible = db.prepare(`
            SELECT 1 FROM teacher_coverage_eligibility e JOIN accounts ac ON ac.id = e.teacher_id
            JOIN json_each(e.subjects) subject
            WHERE e.teacher_id = ? AND ac.role = 'teacher' AND e.active = 1 AND subject.value = ? COLLATE NOCASE
          `).get(teacher, row.subject);
          if (!eligible) fail(400, 'Choose a teacher approved for this subject.');
          const clash = db.prepare(`
            SELECT 1 ${sessionTables}
            WHERE s.date = ? AND s.period_key = ? AND s.state <> 'cancelled' AND s.id <> ?
              AND (a.teacher_key IN (?, ?) OR (c.action = 'assign' AND c.teacher_id = ?)) LIMIT 1
          `).get(row.date, row.periodKey, row.id, row.teacherKey, String(teacher), teacher);
          if (clash) fail(409, 'One of the teachers already has a class in that period.');
        }
        db.prepare(`
          INSERT INTO attendance_coverage_events (session_id, version, teacher_id, admin_id, action, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(row.id, row.version + 1, revoking ? row.coverTeacherId : teacherId,
          user.id, revoking ? 'revoke' : 'assign', new Date().toISOString());
        applySessionUpdate(row, 'awaiting_upload', '[]', null, null, { corners: null, annotations: '{}' });
        return sessionItem(readSession.get(row.id));
      });
    },

    adminSessionHistory(user, id) {
      if (user?.role !== 'admin') fail(403, 'Administrator access is required.');
      const row = authorizedSession(user, id);
      const withAccounts = hasAccounts.get();
      const revisions = db.prepare(`
        SELECT r.version, r.action, ${withAccounts ? 'a.username' : 'NULL'} AS actorUsername,
          r.created_at AS createdAt
        FROM attendance_revisions r
        ${withAccounts ? 'LEFT JOIN accounts a ON a.id = r.actor_id' : ''}
        WHERE r.session_id = ? AND r.version <= ? ORDER BY r.version DESC
      `).all(row.id, row.version);
      const coverage = withAccounts ? db.prepare(`
        SELECT c.version, c.action, a.username AS actorUsername, t.username AS substituteUsername, c.created_at AS createdAt
        FROM attendance_coverage_events c
        LEFT JOIN accounts a ON a.id = c.admin_id LEFT JOIN accounts t ON t.id = c.teacher_id
        WHERE c.session_id = ?
      `).all(row.id) : [];
      return [...revisions, ...coverage].sort((a, b) => b.version - a.version);
    },

    save(user, id, input) {
      const { version, marks, annotations, photo, photoCorners, review, reason, publish = false } = input ?? {};
      return write(() => {
        const row = registerSession(user, id);
        requireCurrent(row, version);
        if (user.role === 'teacher' && row.coverTeacherId != null &&
            (row.publishedVersion === null ? user.id !== row.coverTeacherId : row.teacherKey !== String(user.id))) {
          fail(403, 'This register is assigned to another teacher.');
        }
        if (typeof publish !== 'boolean') fail(400, 'Publish must be a boolean.');
        const snapshot = readSnapshot.all(row.id);
        const nextMarks = marks === undefined ? JSON.parse(row.draftMarks) : normalizedMarks(marks, snapshot);
        const nextReview = review === undefined ? JSON.parse(row.review) : review;
        const rosterIds = new Set(snapshot.map(student => student.id));
        const nextAnnotations = annotations === undefined ? row.draftAnnotations
          : JSON.stringify(normalizedAnnotations(annotations, rosterIds));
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
          addRevision.run(row.id, nextVersion, 'publish', user.id, auditReason, marksJson, photoHash, nextAnnotations);
          for (const mark of nextMarks) {
            if (mark.status === 'present') {
              resolveOpen.run('approved', 'register_corrected', 'The published mark was corrected to present.',
                user.id, row.id, mark.studentId, mark.studentId);
            } else if (mark.status === 'excused') {
              resolveOpen.run('declined', 'excused', 'The published mark was updated to excused.',
                user.id, row.id, mark.studentId, mark.studentId);
            }
          }
        }
        applySessionUpdate(row, publish ? 'published' : 'in_review', marksJson, photoHash,
          publish ? nextVersion : row.publishedVersion, { review: JSON.stringify(nextReview), corners, annotations: nextAnnotations });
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
        addRevision.run(row.id, row.version + 1, 'cancel', user.id, explanation, row.draftMarks, photoHash, row.draftAnnotations);
        resolveOpen.run('declined', 'cancelled', 'This class was cancelled.', user.id, row.id, null, null);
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
          SET state = 'declined', outcome_kind = 'excused', decision_reason = 'An approved absence covers this class.', decided_by = ?,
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
      const requests = db.prepare(`SELECT ${requestFields}, roster.roll_number AS rollNumber, roster.name AS studentName,
          sec.name AS sectionName, s.state AS sessionState, s.assignment_id AS assignmentId, c.outcome_kind AS outcomeKind
        ${requestTables} JOIN attendance_sections sec ON sec.id = s.section_id
        JOIN attendance_session_roster roster ON roster.session_id = c.session_id AND roster.student_id = c.student_id
        ${where} ${order}`).all(...parameters);
      const records = db.prepare(`${studentRecords} ORDER BY s.date, s.id`);
      const standings = new Map();
      return requests.map(request => {
        if (!standings.has(request.studentId)) {
          const subjects = new Map();
          for (const { subject, status } of chronologicalMarks(records.iterate(request.studentId))) {
            if (!status) continue;
            const key = subject.toLowerCase();
            if (!subjects.has(key)) subjects.set(key, newStanding());
            recordMark(subjects.get(key), status);
          }
          standings.set(request.studentId, subjects);
        }
        const { attended, held, recentMarks } = standings.get(request.studentId).get(request.subject.toLowerCase()) ?? newStanding();
        return {
          ...request, subjectStanding: totals(attended, held), recentMarks,
          outcomeKind: request.outcomeKind ?? legacyCorrectionOutcome(request),
        };
      });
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

    decideCorrectionBatch,

    decideCorrection(user, id, input) {
      requireStaff(user);
      const requestIds = [positiveId(id, 'Request ID')];
      return decideCorrectionBatch(user, { ...input, requestIds }).decided[0];
    },

    mailMessages(user) {
      requireStaff(user);
      if (user.role === 'admin') {
        const messages = db.prepare(`
          SELECT m.id, m.sender_name AS senderName, m.recipient_key AS recipientKey,
            m.recipient_name AS recipientName, m.subject, m.body, m.created_at AS createdAt,
            (SELECT COUNT(*) FROM attendance_mail_reads r WHERE r.message_id = m.id) AS readCount
          FROM attendance_mail_messages m
          ORDER BY m.id DESC
          LIMIT 100
        `).all().map(row => ({ ...row }));
        return { messages };
      }
      const key = String(user.id);
      const messages = db.prepare(`
        SELECT m.id, m.sender_name AS senderName, m.recipient_key AS recipientKey,
          m.recipient_name AS recipientName, m.subject, m.body, m.created_at AS createdAt,
          r.read_at AS readAt
        FROM attendance_mail_messages m
        LEFT JOIN attendance_mail_reads r ON r.message_id = m.id AND r.teacher_key = ?
        WHERE m.recipient_key IS NULL OR m.recipient_key = ?
        ORDER BY m.id DESC
        LIMIT 100
      `).all(key, key).map(row => ({ ...row, read: row.readAt !== null }));
      const unreadCount = db.prepare(`
        SELECT COUNT(*) AS count
        FROM attendance_mail_messages m
        LEFT JOIN attendance_mail_reads r ON r.message_id = m.id AND r.teacher_key = ?
        WHERE (m.recipient_key IS NULL OR m.recipient_key = ?) AND r.read_at IS NULL
      `).get(key, key).count;
      return { messages, unreadCount };
    },

    sendMail(user, input) {
      if (user?.role !== 'admin') fail(403, 'Administrator access is required.');
      const { recipientId = null, recipientName = 'All teachers', subject, body } = input ?? {};
      const recipientKey = recipientId === null ? null : String(externalId(recipientId));
      const recipientLabel = requiredText(recipientName, 'Recipient', 150);
      const subjectText = requiredText(subject, 'Subject', 150);
      const bodyText = requiredText(body, 'Message', 2000);
      const senderName = typeof user.username === 'string' && user.username.trim() ? user.username.trim() : 'Administrator';
      return write(() => ({
        ...db.prepare(`
          INSERT INTO attendance_mail_messages (sender_id, sender_name, recipient_key, recipient_name, subject, body)
          VALUES (?, ?, ?, ?, ?, ?)
          RETURNING id, sender_name AS senderName, recipient_key AS recipientKey,
            recipient_name AS recipientName, subject, body, created_at AS createdAt
        `).get(user.id, senderName, recipientKey, recipientLabel, subjectText, bodyText),
        readCount: 0,
      }));
    },

    markMailRead(user, input) {
      if (user?.role !== 'teacher' || user.id == null) fail(403, 'Teacher access is required.');
      const key = String(user.id);
      const { messageId, all = false } = input ?? {};
      if (typeof all !== 'boolean') fail(400, 'The all option must be a boolean.');
      return write(() => {
        if (all) {
          db.prepare(`
            INSERT OR IGNORE INTO attendance_mail_reads (message_id, teacher_key)
            SELECT id, ? FROM attendance_mail_messages
            WHERE recipient_key IS NULL OR recipient_key = ?
          `).run(key, key);
        } else {
          const id = positiveId(messageId, 'Message ID');
          const message = db.prepare(`
            SELECT id FROM attendance_mail_messages
            WHERE id = ? AND (recipient_key IS NULL OR recipient_key = ?)
          `).get(id, key);
          if (!message) fail(404, 'Message not found.');
          db.prepare('INSERT OR IGNORE INTO attendance_mail_reads (message_id, teacher_key) VALUES (?, ?)').run(id, key);
        }
        const unreadCount = db.prepare(`
          SELECT COUNT(*) AS count
          FROM attendance_mail_messages m
          LEFT JOIN attendance_mail_reads r ON r.message_id = m.id AND r.teacher_key = ?
          WHERE (m.recipient_key IS NULL OR m.recipient_key = ?) AND r.read_at IS NULL
        `).get(key, key).count;
        return { unreadCount };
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
      const records = db.prepare(`${studentRecords} ORDER BY s.date DESC, s.period, s.id`).all(student);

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
