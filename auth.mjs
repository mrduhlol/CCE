import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const roles = new Set(['admin', 'teacher', 'student']);
const passwordBytes = 1024;
const hashBytes = 32;
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const cookieName = 'cce_session';
const sessionSeconds = 8 * 60 * 60;
const loginWindowMs = 15 * 60 * 1000;
const failureLimit = 10;

function requestError(status, message) {
  return Object.assign(new Error(message), { status });
}

function validUsername(username) {
  return typeof username === 'string' && username.length <= 128
    && username === username.trim() && username.length > 0 && !username.includes('\0');
}

function validPassword(password) {
  return typeof password === 'string' && password.length > 0
    && password.length <= passwordBytes && Buffer.byteLength(password) <= passwordBytes;
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, hashBytes, scryptOptions);
}

function passwordHashAsync(password, salt) {
  return scryptAsync(password, salt, hashBytes, scryptOptions);
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sessionHash(req) {
  const cookies = req.headers?.cookie;
  if (typeof cookies !== 'string') return null;

  for (const cookie of cookies.split(';')) {
    const part = cookie.trim();
    if (!part.startsWith(cookieName + '=')) continue;
    const token = part.slice(cookieName.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? tokenHash(token) : null;
  }
  return null;
}

function setSessionCookie(res, token, maxAge) {
  const cookie = `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
  const previous = res.getHeader?.('Set-Cookie');
  res.setHeader('Set-Cookie', previous === undefined ? cookie : [previous, cookie].flat());
}

export function createAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'teacher', 'student')),
      student_id INTEGER,
      avatar TEXT,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
  `);
  // Clear accidental student links on non-student accounts before enforcing uniqueness.
  if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === 'avatar')) {
    db.exec('ALTER TABLE accounts ADD COLUMN avatar TEXT');
  }
  db.exec("UPDATE accounts SET student_id = NULL WHERE role <> 'student' AND student_id IS NOT NULL");
  // Legacy databases may already hold duplicate student links; skip the index there
  // (checkAccount still prevents new duplicates) instead of failing to open.
  const hasDuplicateStudents = db.prepare(`
    SELECT 1 FROM accounts WHERE student_id IS NOT NULL GROUP BY student_id HAVING COUNT(*) > 1 LIMIT 1
  `).get();
  if (!hasDuplicateStudents) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS accounts_student_id ON accounts(student_id) WHERE student_id IS NOT NULL');
  }

  const publicColumns = 'id, username, role, student_id AS studentId, avatar';
  const findAccount = db.prepare(`SELECT ${publicColumns} FROM accounts WHERE username = ?`);
  const findCredentials = db.prepare(`
    SELECT ${publicColumns}, password_salt, password_hash FROM accounts WHERE username = ?
  `);
  const insertAccount = db.prepare(`
    INSERT INTO accounts (username, role, student_id, avatar, password_salt, password_hash)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(username) DO NOTHING
    RETURNING ${publicColumns}
  `);
  const updateAvatar = db.prepare(`UPDATE accounts SET avatar = ? WHERE id = ? RETURNING ${publicColumns}`);
  const findStudentAccount = db.prepare('SELECT id FROM accounts WHERE student_id = ?');
  const accountsByRole = db.prepare(`
    SELECT ${publicColumns} FROM accounts WHERE role = ? ORDER BY username
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)
  `);
  const findSession = db.prepare(`
    SELECT a.id, a.username, a.role, a.student_id AS studentId, a.avatar
    FROM sessions AS s JOIN accounts AS a ON a.id = s.account_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  const failures = new Map();
  const dummySalt = randomBytes(16);
  const dummyHash = Buffer.alloc(hashBytes);

  // Validates the request and returns either { existing } or { username, password, role, studentId }.
  function checkAccount(details, allowExisting) {
    const { username, password, role, studentId = null, avatar = null } = details ?? {};
    if (!validUsername(username)) throw requestError(400, 'Invalid account details');
    const existing = findAccount.get(username);
    if (existing) {
      if (allowExisting) {
        if (avatar && !existing.avatar) return { existing: { ...updateAvatar.get(avatar, existing.id) } };
        return { existing: { ...existing } };
      }
      throw requestError(409, 'Username already exists');
    }
    if (!validPassword(password) || !roles.has(role)
      || (studentId !== null && (!Number.isSafeInteger(studentId) || role !== 'student'))
      || (avatar !== null && typeof avatar !== 'string')) {
      throw requestError(400, 'Invalid account details');
    }
    if (studentId !== null && findStudentAccount.get(studentId)) {
      throw requestError(409, 'An account already exists for this student.');
    }
    return { username, password, role, studentId, avatar };
  }

  function storeAccount({ username, role, studentId, avatar = null }, salt, hash, allowExisting) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (studentId !== null && findStudentAccount.get(studentId)) {
        throw requestError(409, 'An account already exists for this student.');
      }
      let account;
      try {
        account = insertAccount.get(username, role, studentId, avatar, salt.toString('hex'), hash.toString('hex'));
      } catch (error) {
        if (studentId !== null && /UNIQUE constraint failed: accounts\.student_id/.test(error.message)) {
          throw requestError(409, 'An account already exists for this student.');
        }
        throw error;
      }
      if (account) {
        db.exec('COMMIT');
        return { ...account };
      }
      if (allowExisting) {
        const existing = { ...findAccount.get(username) };
        db.exec('COMMIT');
        return existing;
      }
      throw requestError(409, 'Username already exists');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    // Synchronous on purpose: only used while createApp() seeds demo data at startup.
    ensureAccount(details) {
      const checked = checkAccount(details, true);
      if (checked.existing) return checked.existing;
      const salt = randomBytes(16);
      return storeAccount(checked, salt, passwordHash(checked.password, salt), true);
    },

    async createAccount(details, { beforeCommit } = {}) {
      const checked = checkAccount(details, false);
      const salt = randomBytes(16);
      const hash = await passwordHashAsync(checked.password, salt);
      beforeCommit?.();
      return storeAccount(checked, salt, hash, false);
    },

    async login(req, res, credentials, requiredRole) {
      const { username, password } = credentials ?? {};
      const now = Date.now();
      // Use the socket peer so changing usernames or request headers cannot reset the limit.
      const peer = req.socket?.remoteAddress ?? 'local';
      for (const [address, attempt] of failures) {
        if (attempt.until <= now) failures.delete(address);
      }
      let attempt = failures.get(peer);
      if (!attempt) {
        attempt = { count: 0, until: now + loginWindowMs };
        failures.set(peer, attempt);
      }
      if (attempt.count >= failureLimit) throw requestError(429, 'Too many login attempts');
      // Reserve the attempt synchronously on the shared entry so concurrent logins
      // all count; the reservation is released below if the login succeeds.
      attempt.count += 1;

      const passwordIsValid = validPassword(password);
      const account = validUsername(username) && passwordIsValid
        ? findCredentials.get(username)
        : undefined;
      const salt = account ? Buffer.from(account.password_salt, 'hex') : dummySalt;
      const expected = account ? Buffer.from(account.password_hash, 'hex') : dummyHash;
      let actual;
      try {
        actual = await passwordHashAsync(passwordIsValid ? password : '', salt);
      } catch (error) {
        attempt.count -= 1; // hashing itself failed; not a credential failure
        if (attempt.count === 0 && failures.get(peer) === attempt) failures.delete(peer);
        throw error;
      }
      if (!timingSafeEqual(actual, expected) || !account) return null;
      if (requiredRole && account.role !== requiredRole) {
        throw requestError(403, 'Use a teacher account, or sign in from the main page.');
      }
      attempt.count -= 1; // release the reservation: successful logins are not failures
      if (attempt.count === 0 && failures.get(peer) === attempt) failures.delete(peer);

      const token = randomBytes(32).toString('base64url');
      const previous = sessionHash(req);
      const issuedAt = Date.now();
      deleteExpired.run(issuedAt);
      insertSession.run(tokenHash(token), account.id, issuedAt + sessionSeconds * 1000);
      if (previous) deleteSession.run(previous);
      setSessionCookie(res, token, sessionSeconds);
      const { id, role, studentId, avatar } = account;
      return { id, username: account.username, role, studentId, avatar };
    },

    logout(req, res) {
      const hash = sessionHash(req);
      if (hash) deleteSession.run(hash);
      setSessionCookie(res, '', 0);
    },

    current(req) {
      const hash = sessionHash(req);
      const account = hash && findSession.get(hash, Date.now());
      return account ? { ...account } : null;
    },

    listAccounts(role) {
      if (!roles.has(role)) return [];
      return accountsByRole.all(role).map(account => ({ ...account }));
    },
  };
}
