require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const SqliteSessionStoreFactory = require('better-sqlite3-session-store');
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  console.error('FATAL: set SESSION_SECRET in your .env file (see .env.example). Refusing to start with a default secret.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Database (SQLite file on disk) — users, blocks, reports. No chat content
// is ever persisted: messages only ever live in memory for the life of a
// session and are relayed directly between the two paired sockets.
// ---------------------------------------------------------------------------
const db = new Database(path.join(__dirname, 'data', 'talaqi.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    age_confirmed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    banned INTEGER NOT NULL DEFAULT 0,
    report_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id INTEGER NOT NULL,
    reported_id INTEGER NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS blocks (
    blocker_id INTEGER NOT NULL,
    blocked_id INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  );
`);

const BAN_THRESHOLD = 3; // reports before an account is auto-suspended pending review

// ---------------------------------------------------------------------------
// App + security middleware
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1); // needed if you run behind nginx/Caddy/Render/etc.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      connectSrc: ["'self'", "ws:", "wss:"],
      imgSrc: ["'self'", "data:"]
    }
  }
}));
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const SqliteSessionStore = SqliteSessionStoreFactory(session);
const sessionDb = new Database(path.join(__dirname, 'data', 'sessions.db'));
const sessionMiddleware = session({
  store: new SqliteSessionStore({ client: sessionDb, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
  secret: SESSION_SECRET,
  name: 'talaqi.sid',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: NODE_ENV === 'production', // requires HTTPS in production (see README)
    maxAge: 1000 * 60 * 60 * 12
  }
});
app.use(sessionMiddleware);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'محاولات كثيرة، عاود حاول بعد شوية.' }
});

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------
function publicUser(row) {
  return { id: row.id, username: row.username };
}
function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'غير مسجل الدخول' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.banned) return res.status(403).json({ error: 'الحساب موقوف' });
  req.user = user;
  next();
}

const USERNAME_RE = /^[a-zA-Z0-9_\u0600-\u06FF]{3,20}$/;

app.post('/api/register', authLimiter, (req, res) => {
  const { username, password, ageConfirmed } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'أدخل اسم مستخدم وكلمة سر' });
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'اسم المستخدم غير صالح (3-20 حرف)' });
  if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'كلمة السر يجب أن تكون 8 خانات على الأقل' });
  if (ageConfirmed !== true) return res.status(400).json({ error: 'يجب تأكيد أن عمرك 18 سنة فما فوق' });

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) return res.status(409).json({ error: 'اسم المستخدم مستعمل' });

  const hash = bcrypt.hashSync(password, 12);
  const info = db.prepare(
    'INSERT INTO users (username, password_hash, age_confirmed) VALUES (?, ?, 1)'
  ).run(username, hash);
  req.session.userId = info.lastInsertRowid;
  res.json({ user: { id: info.lastInsertRowid, username } });
});

app.post('/api/login', authLimiter, (req, res) => {
  const { username, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username || '');
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  if (user.banned) return res.status(403).json({ error: 'هذا الحساب موقوف' });
  req.session.userId = user.id;
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session.userId) return res.json({ user: null });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.banned) return res.json({ user: null });
  res.json({ user: publicUser(user) });
});

app.post('/api/report', requireAuth, (req, res) => {
  const { reportedUsername, reason } = req.body || {};
  const reported = db.prepare('SELECT * FROM users WHERE username = ?').get(reportedUsername || '');
  if (!reported) return res.status(404).json({ error: 'مستخدم غير موجود' });
  db.prepare('INSERT INTO reports (reporter_id, reported_id, reason) VALUES (?, ?, ?)')
    .run(req.user.id, reported.id, String(reason || '').slice(0, 300));
  const newCount = reported.report_count + 1;
  db.prepare('UPDATE users SET report_count = ? WHERE id = ?').run(newCount, reported.id);
  if (newCount >= BAN_THRESHOLD) {
    db.prepare('UPDATE users SET banned = 1 WHERE id = ?').run(reported.id);
    forceDisconnect(reported.id);
  }
  res.json({ ok: true });
});

app.post('/api/block', requireAuth, (req, res) => {
  const { blockedUsername } = req.body || {};
  const target = db.prepare('SELECT * FROM users WHERE username = ?').get(blockedUsername || '');
  if (!target) return res.status(404).json({ error: 'مستخدم غير موجود' });
  db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)').run(req.user.id, target.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Real-time matchmaking + chat over Socket.IO
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: false } // same-origin only
});

// Share the express session with socket.io so sockets are authenticated.
io.engine.use(sessionMiddleware);

const waitingQueue = [];       // array of socket ids waiting for a match
const roomOf = new Map();      // socketId -> roomId
const partnerOf = new Map();   // socketId -> partner socketId
const userOfSocket = new Map();// socketId -> {id, username}
const msgTimestamps = new Map(); // socketId -> array of recent message times (rate limit)

function isBlockedPair(idA, idB) {
  const row = db.prepare(
    'SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)'
  ).get(idA, idB, idB, idA);
  return !!row;
}

function forceDisconnect(userId) {
  for (const [sid, u] of userOfSocket.entries()) {
    if (u.id === userId) {
      const s = io.sockets.sockets.get(sid);
      if (s) { s.emit('banned'); s.disconnect(true); }
    }
  }
}

io.use((socket, next) => {
  const sess = socket.request.session;
  if (!sess || !sess.userId) return next(new Error('unauthorized'));
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(sess.userId);
  if (!user || user.banned) return next(new Error('unauthorized'));
  socket.userId = user.id;
  socket.username = user.username;
  next();
});

function removeFromQueue(socketId) {
  const i = waitingQueue.indexOf(socketId);
  if (i !== -1) waitingQueue.splice(i, 1);
}

function tryMatch(socket) {
  // find a waiting partner that isn't this user and isn't a blocked pair
  for (let i = 0; i < waitingQueue.length; i++) {
    const otherId = waitingQueue[i];
    if (otherId === socket.id) continue;
    const otherUser = userOfSocket.get(otherId);
    if (!otherUser) continue;
    if (isBlockedPair(socket.userId, otherUser.id)) continue;
    const otherSocket = io.sockets.sockets.get(otherId);
    if (!otherSocket) continue;

    waitingQueue.splice(i, 1);
    const roomId = crypto.randomUUID();
    socket.join(roomId);
    otherSocket.join(roomId);
    roomOf.set(socket.id, roomId);
    roomOf.set(otherId, roomId);
    partnerOf.set(socket.id, otherId);
    partnerOf.set(otherId, socket.id);

    socket.emit('matched', { partnerUsername: otherUser.username });
    otherSocket.emit('matched', { partnerUsername: socket.username });
    return true;
  }
  return false;
}

io.on('connection', (socket) => {
  userOfSocket.set(socket.id, { id: socket.userId, username: socket.username });

  socket.on('find', () => {
    leaveCurrentRoom(socket, false);
    if (!tryMatch(socket)) {
      waitingQueue.push(socket.id);
      socket.emit('searching');
    }
  });

  socket.on('message', (text) => {
    if (typeof text !== 'string') return;
    const clean = text.trim().slice(0, 500);
    if (!clean) return;

    // basic per-socket rate limit: max 8 messages per 5 seconds
    const now = Date.now();
    const arr = (msgTimestamps.get(socket.id) || []).filter(t => now - t < 5000);
    arr.push(now);
    msgTimestamps.set(socket.id, arr);
    if (arr.length > 8) {
      socket.emit('system', 'رسائل كثيرة بسرعة، هدّي شوية.');
      return;
    }

    const partnerId = partnerOf.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (!partnerSocket) return;
    partnerSocket.emit('message', { text: clean, from: socket.username });
  });

  socket.on('leave', () => leaveCurrentRoom(socket, true));

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    leaveCurrentRoom(socket, false);
    userOfSocket.delete(socket.id);
    msgTimestamps.delete(socket.id);
  });

  function leaveCurrentRoom(sock, notifySelf) {
    const partnerId = partnerOf.get(sock.id);
    const roomId = roomOf.get(sock.id);
    if (roomId) sock.leave(roomId);
    roomOf.delete(sock.id);
    partnerOf.delete(sock.id);
    if (partnerId) {
      partnerOf.delete(partnerId);
      roomOf.delete(partnerId);
      const partnerSocket = io.sockets.sockets.get(partnerId);
      if (partnerSocket) partnerSocket.emit('partner_left');
    }
    if (notifySelf) socket.emit('left');
  }
});

server.listen(PORT, () => {
  console.log(`Talaqi listening on http://localhost:${PORT} (${NODE_ENV})`);
});
