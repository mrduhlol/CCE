import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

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
    && username.trim().length > 0 && !username.includes('\0');
}

function validPassword(password) {
  return typeof password === 'string' && password.length > 0
    && password.length <= passwordBytes && Buffer.byteLength(password) <= passwordBytes;
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, hashBytes, scryptOptions);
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

  const publicColumns = 'id, username, role, student_id AS studentId';
  const findAccount = db.prepare(`SELECT ${publicColumns} FROM accounts WHERE username = ?`);
  const findCredentials = db.prepare(`
    SELECT ${publicColumns}, password_salt, password_hash FROM accounts WHERE username = ?
  `);
  const insertAccount = db.prepare(`
    INSERT INTO accounts (username, role, student_id, password_salt, password_hash)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(username) DO NOTHING
    RETURNING ${publicColumns}
  `);
  const accountsByRole = db.prepare(`
    SELECT ${publicColumns} FROM accounts WHERE role = ? ORDER BY username
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)
  `);
  const findSession = db.prepare(`
    SELECT a.id, a.username, a.role, a.student_id AS studentId
    FROM sessions AS s JOIN accounts AS a ON a.id = s.account_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  const failures = new Map();
  const dummySalt = randomBytes(16);
  const dummyHash = Buffer.alloc(hashBytes);

  function addAccount(details, allowExisting) {
    const { username, password, role, studentId = null } = details ?? {};
    if (!validUsername(username)) throw requestError(400, 'Invalid account details');
    const existing = findAccount.get(username);
    if (existing) {
      if (allowExisting) return { ...existing };
      throw requestError(409, 'Username already exists');
    }
    if (!validPassword(password) || !roles.has(role)
      || (studentId !== null && !Number.isSafeInteger(studentId))) {
      throw requestError(400, 'Invalid account details');
    }

    const salt = randomBytes(16);
    const hash = passwordHash(password, salt);
    const account = insertAccount.get(username, role, studentId, salt.toString('hex'), hash.toString('hex'));
    if (account) return { ...account };
    if (allowExisting) return { ...findAccount.get(username) };
    throw requestError(409, 'Username already exists');
  }

  return {
    ensureAccount(details) {
      return addAccount(details, true);
    },

    createAccount(details) {
      return addAccount(details, false);
    },

    login(req, res, credentials, requiredRole) {
      const { username, password } = credentials ?? {};
      const now = Date.now();
      // Use the socket peer so changing usernames or request headers cannot reset the limit.
      const peer = req.socket?.remoteAddress ?? 'local';
      for (const [address, attempt] of failures) {
        if (attempt.until <= now) failures.delete(address);
      }
      const attempt = failures.get(peer) ?? { count: 0, until: now + loginWindowMs };
      if (attempt.count >= failureLimit) throw requestError(429, 'Too many login attempts');

      const passwordIsValid = validPassword(password);
      const account = validUsername(username) && passwordIsValid
        ? findCredentials.get(username)
        : undefined;
      const salt = account ? Buffer.from(account.password_salt, 'hex') : dummySalt;
      const expected = account ? Buffer.from(account.password_hash, 'hex') : dummyHash;
      const actual = passwordHash(passwordIsValid ? password : '', salt);
      if (!timingSafeEqual(actual, expected) || !account) {
        attempt.count += 1;
        failures.set(peer, attempt);
        return null;
      }
      if (requiredRole && account.role !== requiredRole) {
        throw requestError(403, 'Use a teacher account, or sign in from the main page.');
      }

      const token = randomBytes(32).toString('base64url');
      const previous = sessionHash(req);
      const issuedAt = Date.now();
      deleteExpired.run(issuedAt);
      insertSession.run(tokenHash(token), account.id, issuedAt + sessionSeconds * 1000);
      if (previous) deleteSession.run(previous);
      setSessionCookie(res, token, sessionSeconds);
      const { id, role, studentId } = account;
      return { id, username: account.username, role, studentId };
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
