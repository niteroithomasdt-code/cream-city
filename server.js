'use strict';
/*
 * CREAM CITY — community sports squares board app
 * Zero npm dependencies. Node.js 24 built-ins only:
 *   http server, node:sqlite storage, node:crypto scrypt password hashing,
 *   httpOnly session cookies, Server-Sent Events for live updates.
 *
 * Run:  node server.js
 * Env:  PORT (default 3000)
 *       DB_PATH (default ./cream-city.db)
 *       ADMIN_PASSCODE (house/admin passcode; if unset, first visitor to
 *                       the House view sets it and it is stored hashed)
 *       SESSION_SECRET (optional; sessions are random tokens stored hashed
 *                       in the DB, secret is used to sign admin cookies)
 *       RESEND_API_KEY (optional; enables house email alerts for player
 *                       signups and Omega-Omega-Omega slot hits via the
 *                       Resend API. Unset = alerts stay in House View only)
 *       HOUSE_ALERT_EMAIL (optional; alert recipient,
 *                       default niteroithomasdt@gmail.com)
 *       HOUSE_ALERT_FROM (optional; alert sender. Default uses Resend's
 *                       onboarding sender, which only delivers to the
 *                       Resend account owner's own email; a verified
 *                       domain sender is better once one is set up)
 */
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'cream-city.db');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_DAYS = 30;
/* House email alerts (Jango, Dec 16, 2026): email the house on every
 * player signup and Omega-Omega-Omega slot hit, on top of the House
 * View feed. Sent through the Resend API with Node's built-in fetch --
 * still zero npm dependencies. No key = log and skip, never block. */
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const HOUSE_ALERT_EMAIL = process.env.HOUSE_ALERT_EMAIL || 'niteroithomasdt@gmail.com';
const HOUSE_ALERT_FROM = process.env.HOUSE_ALERT_FROM || 'Cream City <onboarding@resend.dev>';

/* ---------------- Database ---------------- */
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER,
  is_admin INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS boards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK (type IN ('main','shotgun')),
  title TEXT NOT NULL,
  sport TEXT NOT NULL DEFAULT 'football',
  team_top TEXT NOT NULL DEFAULT '',
  team_side TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  house_square INTEGER,
  numbers_top TEXT,
  numbers_side TEXT,
  numbers TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id INTEGER NOT NULL REFERENCES boards(id),
  square INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  paid INTEGER NOT NULL DEFAULT 0,
  pay_method TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (board_id, square)
);
CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id INTEGER NOT NULL REFERENCES boards(id),
  period INTEGER NOT NULL,
  score_top INTEGER NOT NULL,
  score_side INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (board_id, period)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS house_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('signup','omega_hit')),
  user_id INTEGER REFERENCES users(id),
  display_name TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  seen_at INTEGER
);
`);

/* Migration-safe additions (existing databases on the volume). */
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(boards)').all().map(c => c.name);
  if (!cols.includes('game_time')) db.exec('ALTER TABLE boards ADD COLUMN game_time TEXT');
  if (!cols.includes('game_label')) db.exec('ALTER TABLE boards ADD COLUMN game_label TEXT');
  /* When the board numbers were pulled; drives the Slots spin lock.
   * Boards drawn before this column existed keep NULL and do not lock
   * spins (draw time unknown). */
  if (!cols.includes('numbers_drawn_at')) {
    db.exec('ALTER TABLE boards ADD COLUMN numbers_drawn_at INTEGER');
  }
  const claimCols = db.prepare('PRAGMA table_info(claims)').all().map(c => c.name);
  if (!claimCols.includes('is_free')) {
    db.exec('ALTER TABLE claims ADD COLUMN is_free INTEGER NOT NULL DEFAULT 0');
  }
})();

/* ---------------- Board constants ---------------- */
const MAIN_PRICE = 25;
const SHOTGUN_PRICE = 50;
// [forward, backward] per period for the 100-square board. Pot $2,475.
const MAIN_PAYOUTS = [[300, 100], [375, 125], [300, 100], [875, 300]];
// Per period for shotgun boards. Pot $450.
const SHOTGUN_PAYOUTS = [75, 100, 75, 200];

const SPORTS = {
  football:      { label: 'Football',      periods: ['1st Quarter', 'Halftime', '3rd Quarter', 'Final'] },
  basketball:    { label: 'Basketball',    periods: ['1st Quarter', 'Halftime', '3rd Quarter', 'Final'] },
  baseball:      { label: 'Baseball',      periods: ['3rd Inning', '5th Inning', '7th Inning', 'Final'] },
  boxing:        { label: 'Boxing',        periods: ['Round 4', 'Round 8', 'Round 11', 'Final'] },
  golf:          { label: 'Golf',          periods: ['Round 1', 'Round 2', 'Round 3', 'Final Round'] },
  horse_racing:  { label: 'Horse Racing',  periods: ['Race 1', 'Race 2', 'Race 3', 'Feature Race'] },
  college_football:   { label: 'College Football',   periods: ['1st Quarter', 'Halftime', '3rd Quarter', 'Final'] },
  college_basketball: { label: 'College Basketball', periods: ['1st Half', 'Halftime', '2nd Half', 'Final'] },
  college_baseball:   { label: 'College Baseball',   periods: ['3rd Inning', '5th Inning', '7th Inning', 'Final'] },
  other:         { label: 'Other',         periods: ['Period 1', 'Period 2', 'Period 3', 'Final'] },
};
function periodLabels(sport) {
  return (SPORTS[sport] || SPORTS.other).periods;
}
function squareCount(board) { return board.type === 'main' ? 100 : 10; }

/* ---------------- Passwords & sessions ---------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function createSession(res, userId, isAdmin) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, is_admin, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId || null, isAdmin ? 1 : 0, expires);
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex').slice(0, 32);
  const cookieName = isAdmin ? 'cc_admin' : 'cc_session';
  res.setHeader('Set-Cookie',
    cookieName + '=' + token + '.' + sig +
    '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + (SESSION_DAYS * 24 * 3600) +
    (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
  return token;
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function sessionFromCookie(req, name, wantAdmin) {
  const raw = parseCookies(req)[name];
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const token = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex').slice(0, 32);
  if (sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  if (wantAdmin && !row.is_admin) return null;
  if (!wantAdmin && row.is_admin) return null;
  return row;
}
function currentUser(req) {
  const s = sessionFromCookie(req, 'cc_session', false);
  if (!s || !s.user_id) return null;
  return db.prepare('SELECT id, email, display_name FROM users WHERE id = ?').get(s.user_id) || null;
}
function isAdmin(req) { return !!sessionFromCookie(req, 'cc_admin', true); }
function destroySession(req, res, name) {
  const raw = parseCookies(req)[name];
  if (raw) {
    const token = raw.slice(0, raw.lastIndexOf('.'));
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }
  res.setHeader('Set-Cookie', name + '=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

/* Admin passcode: env wins; otherwise first-run setup stored hashed. */
function adminConfigured() {
  if (process.env.ADMIN_PASSCODE) return true;
  const row = db.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").get();
  return !!row;
}
function associateConfigured() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'associate_hash'").get();
  return !!row;
}
function checkAdminPasscode(passcode) {
  const code = String(passcode);
  if (process.env.ADMIN_PASSCODE) {
    const a = Buffer.from(code);
    const b = Buffer.from(process.env.ADMIN_PASSCODE);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  } else {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").get();
    if (row && verifyPassword(code, row.value)) return true;
  }
  const assoc = db.prepare("SELECT value FROM settings WHERE key = 'associate_hash'").get();
  return assoc ? verifyPassword(code, assoc.value) : false;
}

/* Simple in-memory rate limit for auth endpoints (per IP). */
const authAttempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (authAttempts.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  arr.push(now);
  authAttempts.set(ip, arr);
  return arr.length > 30;
}

/* ---------------- Live updates (Server-Sent Events) ---------------- */
const sseClients = new Set();
function broadcast(event) {
  const payload = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  }
}

/* House notifications (Jango, Dec 15, 2026): tell the house which
 * slots hit (Omega-Omega-Omega) and when a player signs up. Stored
 * so House View shows a feed + unseen badge even if he was not
 * watching; broadcast live so an open House View pops it up at once;
 * and emailed to the house (Dec 16) when RESEND_API_KEY is set.
 * Display name + detail only -- never the player's email. */
function emailAlertStatus() {
  return { configured: !!RESEND_API_KEY, recipient: HOUSE_ALERT_EMAIL };
}
function chicagoTime(ts) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', weekday: 'short', month: 'short',
      day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(ts));
  } catch (e) {
    return new Date(ts).toISOString();
  }
}
/* Fire-and-forget: signup/spin must never wait on or fail because of
 * email. No key, a Resend error, or a network failure just logs. */
function sendHouseAlertEmail(note) {
  if (!RESEND_API_KEY) {
    console.log('[house-email] Email alerts not configured ' +
      '(RESEND_API_KEY unset); skipped ' + note.kind + ' alert for ' +
      note.displayName + '.');
    return;
  }
  const isOmega = note.kind === 'omega_hit';
  const subject = isOmega
    ? 'Cream City: ΩΩΩ hit — ' + note.displayName
    : 'Cream City: new player signup — ' + note.displayName;
  const text = [
    isOmega ? 'ΩΩΩ slot hit on Cream City' : 'New player signup on Cream City',
    '',
    'Who: ' + note.displayName,
    'When: ' + chicagoTime(note.createdAt) + ' (America/Chicago)',
    'What: ' + (note.detail || (isOmega ? 'Hit Omega-Omega-Omega' : 'New player signed up')),
    '',
    'Open House View: https://cream-city-production.up.railway.app',
  ].join('\n');
  (async () => {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + RESEND_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: HOUSE_ALERT_FROM,
          to: [HOUSE_ALERT_EMAIL],
          subject,
          text,
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error('[house-email] Resend rejected ' + note.kind +
          ' alert: HTTP ' + res.status + ' ' + body.slice(0, 300));
      } else {
        console.log('[house-email] Sent ' + note.kind + ' alert to ' +
          HOUSE_ALERT_EMAIL + '.');
      }
    } catch (e) {
      console.error('[house-email] Failed to send ' + note.kind +
        ' alert: ' + (e && e.message ? e.message : e));
    }
  })();
}
function recordHouseNotification(kind, userId, displayName, detail) {
  const now = Date.now();
  const info = db.prepare(
    'INSERT INTO house_notifications (kind, user_id, display_name, detail, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(kind, userId || null, displayName, detail || '', now);
  const note = {
    id: Number(info.lastInsertRowid), kind, displayName,
    detail: detail || '', createdAt: now, seen: false,
  };
  broadcast({ type: 'house-notification', notification: note });
  sendHouseAlertEmail(note);
  return note;
}
function houseNotifications(limit) {
  const rows = db.prepare(
    'SELECT * FROM house_notifications ORDER BY id DESC LIMIT ?'
  ).all(limit || 50);
  const unseen = db.prepare(
    'SELECT COUNT(*) AS n FROM house_notifications WHERE seen_at IS NULL'
  ).get().n;
  return {
    unseen,
    items: rows.map(r => ({
      id: r.id, kind: r.kind, displayName: r.display_name,
      detail: r.detail, createdAt: r.created_at, seen: !!r.seen_at,
    })),
  };
}
setInterval(() => {
  for (const res of sseClients) {
    try { res.write(': heartbeat\n\n'); } catch (e) { sseClients.delete(res); }
  }
}, 25000).unref();

/* ---------------- Winners ---------------- */
function computeWinners(board) {
  const labels = periodLabels(board.sport);
  const scores = db.prepare('SELECT * FROM scores WHERE board_id = ? ORDER BY period').all(board.id);
  const claims = db.prepare(
    `SELECT c.square, u.display_name FROM claims c JOIN users u ON u.id = c.user_id
     WHERE c.board_id = ?`).all(board.id);
  const nameBySquare = {};
  for (const c of claims) nameBySquare[c.square] = c.display_name;
  function winnerName(square) {
    if (square === board.house_square) return 'HOUSE';
    return nameBySquare[square] || 'Open square';
  }
  const winners = [];
  const drawn = board.type === 'main'
    ? !!(board.numbers_top && board.numbers_side)
    : !!board.numbers;
  for (const s of scores) {
    const entry = {
      period: s.period,
      label: labels[s.period] || ('Period ' + (s.period + 1)),
      scoreTop: s.score_top,
      scoreSide: s.score_side,
      drawn,
    };
    if (drawn && board.type === 'main') {
      const topNums = JSON.parse(board.numbers_top);
      const sideNums = JSON.parse(board.numbers_side);
      const topDigit = Math.abs(s.score_top) % 10;
      const sideDigit = Math.abs(s.score_side) % 10;
      const fCol = topNums.indexOf(topDigit);
      const fRow = sideNums.indexOf(sideDigit);
      const bCol = topNums.indexOf(sideDigit);
      const bRow = sideNums.indexOf(topDigit);
      const fSquare = fRow * 10 + fCol;
      const bSquare = bRow * 10 + bCol;
      const scale = board.price / MAIN_PRICE;
      const [fBase, bBase] = MAIN_PAYOUTS[s.period] || [0, 0];
      const fPay = Math.round(fBase * scale), bPay = Math.round(bBase * scale);
      entry.forward = { square: fSquare, name: winnerName(fSquare), amount: fPay, digitTop: topDigit, digitSide: sideDigit };
      entry.backward = { square: bSquare, name: winnerName(bSquare), amount: bPay, digitTop: sideDigit, digitSide: topDigit };
      entry.sameSquare = fSquare === bSquare;
    } else if (drawn && board.type === 'shotgun') {
      const nums = JSON.parse(board.numbers);
      const digit = (Math.abs(s.score_top) + Math.abs(s.score_side)) % 10;
      const square = nums.indexOf(digit);
      entry.shotgun = { square, name: winnerName(square), amount: Math.round((SHOTGUN_PAYOUTS[s.period] || 0) * board.price / SHOTGUN_PRICE), digit };
    }
    winners.push(entry);
  }
  return winners;
}

function boardDetail(board, viewer) {
  const claims = db.prepare(
    `SELECT c.id, c.square, c.user_id, c.paid, c.pay_method, c.is_free, u.display_name
     FROM claims c JOIN users u ON u.id = c.user_id WHERE c.board_id = ?`).all(board.id);
  const admin = viewer && viewer.admin;
  return {
    id: board.id,
    type: board.type,
    title: board.title,
    sport: board.sport,
    sportLabel: (SPORTS[board.sport] || SPORTS.other).label,
    teamTop: board.team_top,
    teamSide: board.team_side,
    gameTime: board.game_time || null,
    gameLabel: board.game_label || null,
    price: board.price,
    status: board.status,
    houseSquare: board.house_square,
    numbersTop: board.numbers_top ? JSON.parse(board.numbers_top) : null,
    numbersSide: board.numbers_side ? JSON.parse(board.numbers_side) : null,
    numbers: board.numbers ? JSON.parse(board.numbers) : null,
    periodLabels: periodLabels(board.sport),
    payouts: board.type === 'main'
      ? MAIN_PAYOUTS.map(p => [Math.round(p[0] * board.price / MAIN_PRICE), Math.round(p[1] * board.price / MAIN_PRICE)])
      : SHOTGUN_PAYOUTS.map(p => Math.round(p * board.price / SHOTGUN_PRICE)),
    pot: (squareCount(board) - 1) * board.price,
    sold: claims.filter(c => !c.is_free).length,
    freeSquares: claims.filter(c => c.is_free).length,
    claimed: claims.length,
    totalSquares: squareCount(board),
    // Community visibility: everyone signed in sees WHO holds each taken
    // square (display name). Emails and payment details stay private:
    // paid/method only for the owner or the house.
    claims: claims.map(c => ({
      square: c.square,
      name: c.display_name,
      mine: !!(viewer && viewer.user && viewer.user.id === c.user_id),
      free: !!c.is_free,
      paid: c.is_free ? true
        : (admin || (viewer && viewer.user && viewer.user.id === c.user_id)) ? !!c.paid : undefined,
      payMethod: admin ? c.pay_method : undefined,
      claimId: admin ? c.id : undefined,
    })),
    winners: computeWinners(board),
    freeSquare: viewer && viewer.user ? freeSquareStatus(viewer.user.id) : null,
  };
}

/* ---------------- HTTP helpers ---------------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 100000) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
function shuffleDigits() {
  const a = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function cleanText(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 80);
}

/* ---------------- House payment settings ----------------
 * Where customers send money (tracked manually, never processed here).
 * Stored in settings so the house can change it without a code change.
 * Seeded once: Zelle to the house email (method 1) and the house Jim
 * payment link (method 2). Jim is filled in only if slot 2 is empty,
 * guarded by a one-time flag so a later house edit/clear is never
 * overwritten or re-seeded on boot. */
(function seedPaymentSettings() {
  const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  seed.run('pay_method_1', 'Zelle');
  seed.run('pay_dest_1', 'niteroithomasdt@gmail.com');
  seed.run('pay_method_2', '');
  seed.run('pay_dest_2', '');
  const get = db.prepare('SELECT value FROM settings WHERE key = ?');
  const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if (!get.get('pay_jim_seeded')) {
    const m2 = get.get('pay_method_2');
    const d2 = get.get('pay_dest_2');
    if ((!m2 || !m2.value) && (!d2 || !d2.value)) {
      set.run('pay_method_2', 'Jim');
      set.run('pay_dest_2', 'https://pay.jim.com/jim_niteroi-dwayne-thomas');
    }
    set.run('pay_jim_seeded', '1');
  }
})();
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : '';
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
function paymentMethods() {
  const out = [];
  for (const n of [1, 2]) {
    const method = getSetting('pay_method_' + n);
    const destination = getSetting('pay_dest_' + n);
    if (method && destination) out.push({ method, destination });
  }
  return out;
}
/* Everything a customer owes across squares, contests, and fantasy. */
function userBalance(userId) {
  const items = [];
  let owed = 0, paidTotal = 0;
  const squares = db.prepare(
    `SELECT b.title, b.price, c.square, c.paid, c.is_free
     FROM claims c JOIN boards b ON b.id = c.board_id
     WHERE c.user_id = ? ORDER BY b.id, c.square`).all(userId);
  for (const s of squares) {
    if (s.is_free) continue; // Omega bonus square: nothing owed, nothing paid
    if (s.paid) paidTotal += s.price;
    else { owed += s.price; items.push({ label: s.title + ' — square #' + (s.square + 1), amount: s.price }); }
  }
  const entries = db.prepare(
    `SELECT c.kind, c.title, c.entry_fee, e.paid
     FROM contest_entries e JOIN contests c ON c.id = e.contest_id
     WHERE e.user_id = ? ORDER BY c.id`).all(userId);
  for (const e of entries) {
    if (e.paid) paidTotal += e.entry_fee;
    else {
      owed += e.entry_fee;
      items.push({ label: (e.kind === 'pickem' ? "Pick'em" : 'Parlay') + ' — ' + e.title, amount: e.entry_fee });
    }
  }
  const teams = db.prepare(
    `SELECT l.name, l.entry_fee, t.paid
     FROM fantasy_teams t JOIN fantasy_leagues l ON l.id = t.league_id
     WHERE t.user_id = ? ORDER BY l.id`).all(userId);
  for (const t of teams) {
    if (t.paid) paidTotal += t.entry_fee;
    else { owed += t.entry_fee; items.push({ label: 'Fantasy — ' + t.name, amount: t.entry_fee }); }
  }
  return { owed, paidTotal, items };
}
function paymentInfoFor(user) {
  const bal = userBalance(user.id);
  return {
    methods: paymentMethods(),
    owed: bal.owed,
    paidTotal: bal.paidTotal,
    items: bal.items,
    displayName: user.display_name,
    memoNote: 'Put your display name (' + user.display_name + ') in the memo so the house knows it is you.',
  };
}

/* ---------------- Game schedules (NFL / NBA / MLB) ----------------
 * Live from free public APIs, cached 30 minutes server-side.
 * ESPN's scoreboard date-range query is unreliable (400s), so NFL is
 * fetched week by week and NBA day by day. MLB uses the Stats API.
 * Any failure returns an empty list + error note; manual board
 * creation always still works. */
const scheduleCache = new Map(); // sport -> { at, games }
const SCHEDULE_TTL = 30 * 60 * 1000;

async function fetchJson(url) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'CreamCity/1.0', 'Accept': 'application/json' },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      lastErr = e;
    } finally { clearTimeout(timer); }
  }
  throw lastErr || new Error('Fetch failed');
}

function espnGames(data, sport, label) {
  const out = [];
  for (const e of (data && data.events) || []) {
    const comp = (e.competitions || [])[0] || {};
    const teams = {};
    const scores = {};
    for (const c of comp.competitors || []) {
      teams[c.homeAway] = c.team && c.team.displayName;
      scores[c.homeAway] = c.score != null ? String(c.score) : null;
    }
    if (!teams.away || !teams.home) continue;
    const state = e.status && e.status.type && e.status.type.state;
    out.push({
      id: String(e.id),
      sport,
      away: teams.away,
      home: teams.home,
      awayScore: scores.away,
      homeScore: scores.home,
      state: state || null,
      startTime: new Date(e.date).toISOString(),
      venue: (comp.venue && comp.venue.fullName) || null,
      label: label || null,
      status: (e.status && e.status.type && e.status.type.description) || null,
    });
  }
  return out;
}

async function fetchNflSchedule() {
  const base = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
  const current = await fetchJson(base).catch(() => ({}));
  const seasonType = (current.season && current.season.type) || 2;
  const currentWeek = (current.week && current.week.number) || 1;
  const jobs = [];
  if (seasonType <= 2) {
    for (let w = Math.max(1, currentWeek - 1); w <= 18; w++) {
      jobs.push(fetchJson(base + '?seasontype=2&week=' + w)
        .then(d => espnGames(d, 'nfl', 'Week ' + w)).catch(() => []));
    }
  }
  const rounds = ['Wild Card', 'Divisional Round', 'Conference Championship', 'Super Bowl'];
  const firstPlayoffWeek = seasonType === 3 ? Math.max(1, currentWeek) : 1;
  for (let w = firstPlayoffWeek; w <= 4; w++) {
    jobs.push(fetchJson(base + '?seasontype=3&week=' + w)
      .then(d => espnGames(d, 'nfl', rounds[w - 1])).catch(() => []));
  }
  const seen = new Set();
  const games = [];
  for (const list of await Promise.all(jobs)) {
    for (const g of list) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      games.push(g);
    }
  }
  return games;
}

async function fetchNbaSchedule() {
  const base = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=';
  const days = [];
  for (let i = -7; i < 45; i++) {
    const d = new Date(Date.now() + i * 86400000);
    days.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  const games = [];
  const seen = new Set();
  for (let i = 0; i < days.length; i += 15) {
    const batch = days.slice(i, i + 15).map(day =>
      fetchJson(base + day).then(d => espnGames(d, 'nba', null)).catch(() => []));
    for (const list of await Promise.all(batch)) {
      for (const g of list) {
        if (seen.has(g.id)) continue;
        seen.add(g.id);
        games.push(g);
      }
    }
  }
  return games;
}

async function fetchMlbSchedule() {
  const now = new Date();
  // Prepare for baseball: spring training through April of the upcoming
  // season; once that window has passed, just the next 45 days.
  const springYear = now.getUTCMonth() >= 9 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  let start = springYear + '-02-01';
  let end = springYear + '-04-30';
  if (now > new Date(end + 'T23:59:59Z')) {
    start = now.toISOString().slice(0, 10);
    end = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
  }
  const url = 'https://statsapi.mlb.com/api/v1/schedule?sportId=1&startDate=' + start + '&endDate=' + end;
  const data = await fetchJson(url);
  const typeLabels = { S: 'Spring Training', R: 'Regular Season', F: 'Wild Card', D: 'Division Series', L: 'League Championship', W: 'World Series', A: 'All-Star' };
  const games = [];
  for (const day of (data && data.dates) || []) {
    for (const g of day.games || []) {
      const state = (g.status && g.status.detailedState) || '';
      if (/cancelled|postponed/i.test(state)) continue;
      games.push({
        id: String(g.gamePk),
        sport: 'mlb',
        away: g.teams.away.team.name,
        home: g.teams.home.team.name,
        awayScore: g.teams.away.score != null ? String(g.teams.away.score) : null,
        homeScore: g.teams.home.score != null ? String(g.teams.home.score) : null,
        state: /final|game over|completed/i.test(state) ? 'post' : null,
        startTime: new Date(g.gameDate).toISOString(),
        venue: (g.venue && g.venue.name) || null,
        label: typeLabels[g.gameType] || null,
        status: state || null,
      });
    }
  }
  return games;
}

async function fetchEspnByDays(path, sport, numDays) {
  const base = 'https://site.api.espn.com/apis/site/v2/sports/' + path + '/scoreboard?dates=';
  const days = [];
  for (let i = -7; i < numDays; i++) {
    const d = new Date(Date.now() + i * 86400000);
    days.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  const games = [];
  const seen = new Set();
  for (let i = 0; i < days.length; i += 15) {
    const batch = days.slice(i, i + 15).map(day =>
      fetchJson(base + day).then(d => espnGames(d, sport, null)).catch(() => []));
    for (const list of await Promise.all(batch)) {
      for (const g of list) {
        if (seen.has(g.id)) continue;
        seen.add(g.id);
        games.push(g);
      }
    }
  }
  return games;
}

async function getSchedule(sport) {
  const hit = scheduleCache.get(sport);
  if (hit && Date.now() - hit.at < SCHEDULE_TTL) return { games: hit.games, cached: true };
  const fetchers = {
    nfl: fetchNflSchedule, nba: fetchNbaSchedule, mlb: fetchMlbSchedule,
    ncaaf: () => fetchEspnByDays('football/college-football', 'ncaaf', 45),
    ncaam: () => fetchEspnByDays('basketball/mens-college-basketball', 'ncaam', 30),
    ncaabaseball: () => fetchEspnByDays('baseball/college-baseball', 'ncaabaseball', 90),
  };
  const cutoff = Date.now() - 8 * 86400000; // keep previous scores from the last week
  const games = (await fetchers[sport]())
    .filter(g => new Date(g.startTime).getTime() >= cutoff)
    .sort((a, b) => a.startTime < b.startTime ? -1 : 1);
  scheduleCache.set(sport, { at: Date.now(), games });
  return { games, cached: false };
}


/* ---------------- Contests: Pick'em, Parlay, Fantasy ----------------
 * Peer-to-peer pot contests. Entries go into one pot; winner(s) take
 * the pot. The house does not bank bets or pay odds. Payments are
 * tracked manually (Cash App / Zelle, marked paid by the house),
 * same as squares. Schema is CREATE TABLE IF NOT EXISTS so the live
 * database upgrades in place. */
db.exec(`
CREATE TABLE IF NOT EXISTS contests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('pickem','parlay')),
  title TEXT NOT NULL,
  week_label TEXT NOT NULL DEFAULT '',
  season_type INTEGER NOT NULL DEFAULT 2,
  week INTEGER,
  entry_fee INTEGER NOT NULL DEFAULT 10,
  picks_required INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  lock_time TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contest_games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id),
  espn_id TEXT,
  away TEXT NOT NULL,
  home TEXT NOT NULL,
  start_time TEXT NOT NULL,
  spread REAL,
  spread_source TEXT NOT NULL DEFAULT '',
  away_score INTEGER,
  home_score INTEGER,
  final INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS contest_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contest_id INTEGER NOT NULL REFERENCES contests(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  tiebreaker INTEGER,
  paid INTEGER NOT NULL DEFAULT 0,
  pay_method TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (contest_id, user_id)
);
CREATE TABLE IF NOT EXISTS contest_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES contest_entries(id),
  game_id INTEGER NOT NULL REFERENCES contest_games(id),
  pick TEXT NOT NULL CHECK (pick IN ('away','home')),
  UNIQUE (entry_id, game_id)
);
CREATE TABLE IF NOT EXISTS fantasy_leagues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  team_count INTEGER NOT NULL DEFAULT 8,
  entry_fee INTEGER NOT NULL DEFAULT 25,
  draft_note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'joining',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fantasy_teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id INTEGER NOT NULL REFERENCES fantasy_leagues(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  team_name TEXT NOT NULL,
  draft_slot INTEGER,
  paid INTEGER NOT NULL DEFAULT 0,
  pay_method TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (league_id, user_id)
);
CREATE TABLE IF NOT EXISTS fantasy_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id INTEGER NOT NULL REFERENCES fantasy_leagues(id),
  team_id INTEGER NOT NULL REFERENCES fantasy_teams(id),
  player_key TEXT NOT NULL,
  player_name TEXT NOT NULL,
  position TEXT NOT NULL,
  nfl_team TEXT NOT NULL DEFAULT '',
  pick_no INTEGER NOT NULL,
  UNIQUE (league_id, player_key)
);
CREATE TABLE IF NOT EXISTS fantasy_lineups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id INTEGER NOT NULL REFERENCES fantasy_leagues(id),
  team_id INTEGER NOT NULL REFERENCES fantasy_teams(id),
  week INTEGER NOT NULL,
  slot TEXT NOT NULL,
  player_key TEXT NOT NULL,
  UNIQUE (league_id, team_id, week, slot)
);
CREATE TABLE IF NOT EXISTS fantasy_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id INTEGER NOT NULL REFERENCES fantasy_leagues(id),
  team_id INTEGER NOT NULL REFERENCES fantasy_teams(id),
  week INTEGER NOT NULL,
  points REAL NOT NULL,
  UNIQUE (league_id, team_id, week)
);
CREATE TABLE IF NOT EXISTS fantasy_custom_players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  league_id INTEGER NOT NULL REFERENCES fantasy_leagues(id),
  player_name TEXT NOT NULL,
  position TEXT NOT NULL,
  nfl_team TEXT NOT NULL DEFAULT ''
);
`);

const FANTASY_SLOTS = ['QB', 'RB1', 'RB2', 'WR1', 'WR2', 'TE', 'FLEX', 'K', 'DST'];
const FANTASY_ROUNDS = 15; // 9 starters + 6 bench
const FANTASY_POS_CAPS = { QB: 3, RB: 6, WR: 6, TE: 3, K: 2, DST: 2 };

/* Fetch one NFL week from ESPN including live spreads (DraftKings via
 * ESPN) and final scores. spread = home team's spread (negative =
 * home favored), verified against odds.details / favorite flags. */
async function fetchNflWeek(seasonType, week) {
  const base = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
  let url = base;
  if (week) url += '?seasontype=' + seasonType + '&week=' + week;
  const data = await fetchJson(url);
  const games = [];
  for (const e of (data && data.events) || []) {
    const comp = (e.competitions || [])[0] || {};
    const teams = {};
    for (const c of comp.competitors || []) {
      teams[c.homeAway] = {
        name: c.team && c.team.displayName,
        score: c.score != null ? parseInt(c.score, 10) : null,
      };
    }
    if (!teams.away || !teams.home || !teams.away.name || !teams.home.name) continue;
    const state = e.status && e.status.type && e.status.type.state;
    const odds = (comp.odds || [])[0] || null;
    let spread = null, spreadSource = '';
    if (odds && typeof odds.spread === 'number') {
      spread = odds.spread; // home team spread
      spreadSource = 'Live line (' + ((odds.provider && odds.provider.name) || 'ESPN') +
        (odds.details ? ': ' + odds.details : '') + ')';
    }
    games.push({
      espnId: String(e.id),
      away: teams.away.name,
      home: teams.home.name,
      startTime: new Date(e.date).toISOString(),
      spread, spreadSource,
      awayScore: state === 'post' ? teams.away.score : null,
      homeScore: state === 'post' ? teams.home.score : null,
      final: state === 'post' ? 1 : 0,
      state: state || 'pre',
    });
  }
  games.sort((a, b) => a.startTime < b.startTime ? -1 : 1);
  return {
    seasonType: (data.season && data.season.type) || seasonType || 2,
    week: (data.week && data.week.number) || week || null,
    games,
  };
}

function contestGames(contestId) {
  return db.prepare('SELECT * FROM contest_games WHERE contest_id = ? ORDER BY start_time, id')
    .all(contestId);
}

/* Grade a contest from stored final scores. Returns standings rows. */
function contestStandings(contest) {
  const games = contestGames(contest.id);
  const byId = {};
  for (const g of games) byId[g.id] = g;
  const entries = db.prepare(
    `SELECT e.*, u.display_name FROM contest_entries e
     JOIN users u ON u.id = e.user_id WHERE e.contest_id = ?`).all(contest.id);
  const allFinal = games.length > 0 && games.every(g => g.final);
  // Tiebreaker game = last game to kick off (Monday night).
  const tbGame = games.length ? games[games.length - 1] : null;
  const tbTotal = tbGame && tbGame.final ? tbGame.away_score + tbGame.home_score : null;
  const rows = entries.map(e => {
    const picks = db.prepare('SELECT * FROM contest_picks WHERE entry_id = ?').all(e.id);
    let correct = 0, covers = 0, pushes = 0, losses = 0, graded = 0;
    const pickResults = {};
    for (const p of picks) {
      const g = byId[p.game_id];
      if (!g || !g.final) { pickResults[p.game_id] = null; continue; }
      graded++;
      if (contest.kind === 'pickem') {
        const winner = g.away_score > g.home_score ? 'away'
          : g.home_score > g.away_score ? 'home' : 'tie';
        const ok = p.pick === winner;
        if (ok) correct++;
        pickResults[p.game_id] = ok ? 'win' : 'loss';
      } else {
        // Cover: picked team's score + its spread beats the other score.
        const pickedScore = p.pick === 'home' ? g.home_score : g.away_score;
        const otherScore = p.pick === 'home' ? g.away_score : g.home_score;
        const pickedSpread = p.pick === 'home' ? (g.spread || 0) : -(g.spread || 0);
        const margin = pickedScore + pickedSpread - otherScore;
        if (margin > 0) { covers++; pickResults[p.game_id] = 'win'; }
        else if (margin === 0) { pushes++; pickResults[p.game_id] = 'push'; }
        else { losses++; pickResults[p.game_id] = 'loss'; }
      }
    }
    return {
      entryId: e.id, userId: e.user_id, name: e.display_name,
      tiebreaker: e.tiebreaker,
      tiebreakerDiff: (tbTotal != null && e.tiebreaker != null)
        ? Math.abs(e.tiebreaker - tbTotal) : null,
      paid: !!e.paid, payMethod: e.pay_method,
      correct, covers, pushes, losses, graded,
      picks: picks.map(p => ({ gameId: p.game_id, pick: p.pick, result: pickResults[p.game_id] })),
      perfect: contest.kind === 'parlay' && graded > 0 && losses === 0 && covers > 0,
      winner: false, share: 0,
    };
  });
  // Winner determination only once every game is final.
  let winners = [];
  if (allFinal && rows.length) {
    if (contest.kind === 'pickem') {
      const best = Math.max(...rows.map(r => r.correct));
      let tied = rows.filter(r => r.correct === best);
      if (tied.length > 1 && tied.every(r => r.tiebreakerDiff != null)) {
        const bestDiff = Math.min(...tied.map(r => r.tiebreakerDiff));
        tied = tied.filter(r => r.tiebreakerDiff === bestDiff);
      }
      winners = tied;
    } else {
      const perfect = rows.filter(r => r.perfect);
      if (perfect.length) {
        winners = perfect;
      } else {
        const bestCovers = Math.max(...rows.map(r => r.covers));
        let tied = rows.filter(r => r.covers === bestCovers);
        const fewestLosses = Math.min(...tied.map(r => r.losses));
        winners = tied.filter(r => r.losses === fewestLosses);
      }
    }
    const pot = rows.length * contest.entry_fee;
    for (const w of winners) { w.winner = true; w.share = Math.round((pot / winners.length) * 100) / 100; }
  }
  rows.sort((a, b) => contest.kind === 'pickem'
    ? (b.correct - a.correct) ||
      ((a.tiebreakerDiff == null ? 9999 : a.tiebreakerDiff) -
       (b.tiebreakerDiff == null ? 9999 : b.tiebreakerDiff))
    : (b.covers - a.covers) || (a.losses - b.losses));
  return { rows, allFinal, pot: rows.length * contest.entry_fee, winners: winners.map(w => w.entryId) };
}

function contestDetail(contest, viewer) {
  const games = contestGames(contest.id);
  const { rows, allFinal, pot } = contestStandings(contest);
  const locked = contest.status !== 'open' ||
    (contest.lock_time && new Date(contest.lock_time).getTime() <= Date.now());
  const admin = viewer && viewer.admin;
  return {
    id: contest.id, kind: contest.kind, title: contest.title,
    weekLabel: contest.week_label, entryFee: contest.entry_fee,
    picksRequired: contest.picks_required, status: contest.status,
    lockTime: contest.lock_time, locked: !!locked, allFinal, pot,
    entries: rows.length,
    games: games.map(g => ({
      id: g.id, espnId: g.espn_id, away: g.away, home: g.home,
      startTime: g.start_time, spread: g.spread, spreadSource: g.spread_source,
      awayScore: g.away_score, homeScore: g.home_score, final: !!g.final,
    })),
    standings: rows.map(r => ({
      entryId: r.entryId, name: r.name,
      mine: !!(viewer && viewer.user && viewer.user.id === r.userId),
      tiebreaker: r.tiebreaker, tiebreakerDiff: r.tiebreakerDiff,
      correct: r.correct, covers: r.covers, pushes: r.pushes, losses: r.losses,
      graded: r.graded, perfect: r.perfect, winner: r.winner, share: r.share,
      // Picks are public once locked (community board); before lock only your own.
      picks: (locked || admin || (viewer && viewer.user && viewer.user.id === r.userId))
        ? r.picks : [],
      paid: (admin || (viewer && viewer.user && viewer.user.id === r.userId)) ? r.paid : undefined,
      payMethod: admin ? r.payMethod : undefined,
    })),
  };
}

/* ---- Fantasy player pool: live ESPN rosters, seed fallback ---- */
const PLAYER_SEED = [["Joey Aguilar", "QB", "ARI"], ["Tyler Allgeier", "RB", "ARI"], ["Carson Beck", "QB", "ARI"], ["Jalen Brooks", "WR", "ARI"], ["Phillip Dorsett II", "WR", "ARI"], ["Simi Fehoko", "WR", "ARI"], ["Jerome Ford", "RB", "ARI"], ["Elijah Higgins", "TE", "ARI"], ["Evan Hull", "RB", "ARI"], ["Hunter Long", "TE", "ARI"], ["Reggie Virgil", "WR", "ARI"], ["Chad Ryland", "K", "ARI"], ["Chris Blair", "WR", "ATL"], ["Zachariah Branch", "WR", "ATL"], ["Beaux Collins", "WR", "ATL"], ["Andy Dalton", "QB", "ATL"], ["Jahan Dotson", "WR", "ATL"], ["Khalil Herbert", "RB", "ATL"], ["Austin Hooper", "TE", "ATL"], ["Daniel Jones", "QB", "ATL"], ["Jam Miller", "RB", "ATL"], ["Nick Muse", "TE", "ATL"], ["Bijan Robinson", "RB", "ATL"], ["Jake Moody", "K", "ATL"], ["Rasheen Ali", "RB", "BAL"], ["Mark Andrews", "TE", "BAL"], ["Rashod Bateman", "WR", "BAL"], ["Jacoby Brissett", "QB", "BAL"], ["Josh Cuevas", "TE", "BAL"], ["Joe Fagnano", "QB", "BAL"], ["Zay Flowers", "WR", "BAL"], ["Derrick Henry", "RB", "BAL"], ["Justice Hill", "RB", "BAL"], ["Ja'Kobi Lane", "WR", "BAL"], ["Gage Larvadain", "WR", "BAL"], ["Riley Patterson", "K", "BAL"], ["Josh Allen", "QB", "BUF"], ["Kyle Allen", "QB", "BUF"], ["Skyler Bell", "WR", "BUF"], ["Keon Coleman", "WR", "BUF"], ["James Cook III", "RB", "BUF"], ["Ray Davis", "RB", "BUF"], ["Greg Dortch", "WR", "BUF"], ["Jackson Hawes", "TE", "BUF"], ["Ty Johnson", "RB", "BUF"], ["Dalton Kincaid", "TE", "BUF"], ["DJ Moore", "WR", "BUF"], ["Tyler Bass", "K", "BUF"], ["Jonathon Brooks", "RB", "CAR"], ["Jalen Coker", "WR", "CAR"], ["Trevor Etienne", "RB", "CAR"], ["Mitchell Evans", "TE", "CAR"], ["Feleipe Franks", "TE", "CAR"], ["Chuba Hubbard", "RB", "CAR"], ["Haynes King", "QB", "CAR"], ["Tetairoa McMillan", "WR", "CAR"], ["John Metchie III", "WR", "CAR"], ["Kenny Pickett", "QB", "CAR"], ["Ja'seem Reed", "WR", "CAR"], ["Ryan Fitzgerald", "K", "CAR"], ["Salvon Ahmed", "RB", "CHI"], ["Tyson Bagent", "QB", "CHI"], ["Luther Burden III", "WR", "CHI"], ["Stephen Carlson", "TE", "CHI"], ["Qadir Ismail", "TE", "CHI"], ["Roschon Johnson", "RB", "CHI"], ["Case Keenum", "QB", "CHI"], ["Kyle Monangai", "RB", "CHI"], ["Rome Odunze", "WR", "CHI"], ["Kalif Raymond", "WR", "CHI"], ["Zavion Thomas", "WR", "CHI"], ["Cairo Santos", "K", "CHI"], ["Tahj Brooks", "RB", "CIN"], ["Chase Brown", "RB", "CIN"], ["Joe Burrow", "QB", "CIN"], ["Ja'Marr Chase", "WR", "CIN"], ["Sean Clifford", "QB", "CIN"], ["Jack Endries", "TE", "CIN"], ["Mike Gesicki", "TE", "CIN"], ["Tee Higgins", "WR", "CIN"], ["Andrei Iosivas", "WR", "CIN"], ["Dohnte Meyers", "WR", "CIN"], ["Samaje Perine", "RB", "CIN"], ["Evan McPherson", "K", "CIN"], ["Dillon Bell", "WR", "CLE"], ["Isaiah Bond", "WR", "CLE"], ["Denzel Boston", "WR", "CLE"], ["KC Concepcion", "WR", "CLE"], ["Harold Fannin Jr.", "TE", "CLE"], ["Dillon Gabriel", "QB", "CLE"], ["Taylen Green", "QB", "CLE"], ["Hassan Haskins", "RB", "CLE"], ["Quinshon Judkins", "RB", "CLE"], ["Zaire Mitchell-Paden", "TE", "CLE"], ["Dylan Sampson", "RB", "CLE"], ["Andre Szmyt", "K", "CLE"], ["Camden Brown", "WR", "DAL"], ["Jake Ferguson", "TE", "DAL"], ["Ryan Flournoy", "WR", "DAL"], ["Sam Howell", "QB", "DAL"], ["CeeDee Lamb", "WR", "DAL"], ["Kendre Miller", "RB", "DAL"], ["Jonathan Mingo", "WR", "DAL"], ["James Mitchell", "TE", "DAL"], ["Dak Prescott", "QB", "DAL"], ["Javonte Williams", "RB", "DAL"], ["Brandon Aubrey", "K", "DAL"], ["Malik Davis", "RB", "DAL"], ["Nate Adkins", "TE", "DEN"], ["Tyler Badie", "RB", "DEN"], ["Dallen Bentley", "TE", "DEN"], ["Pat Bryant", "WR", "DEN"], ["Jonah Coleman", "RB", "DEN"], ["Sam Ehlinger", "QB", "DEN"], ["Troy Franklin", "WR", "DEN"], ["RJ Harvey", "RB", "DEN"], ["Kolbe Katsis", "WR", "DEN"], ["Marvin Mims Jr.", "WR", "DEN"], ["Bo Nix", "QB", "DEN"], ["Wil Lutz", "K", "DEN"], ["DeAndre Carter", "WR", "DET"], ["Tyler Conklin", "TE", "DET"], ["Joshua Dobbs", "QB", "DET"], ["Jahmyr Gibbs", "RB", "DET"], ["Jared Goff", "QB", "DET"], ["Justin Jackson", "RB", "DET"], ["Sam LaPorta", "TE", "DET"], ["Dominic Lovett", "WR", "DET"], ["Tay Martin", "WR", "DET"], ["Isiah Pacheco", "RB", "DET"], ["Amon-Ra St. Brown", "WR", "DET"], ["Jake Bates", "K", "DET"], ["Chris Brooks", "RB", "GB"], ["Matthew Golden", "WR", "GB"], ["Josh Jacobs", "RB", "GB"], ["Kaleb Johnson", "RB", "GB"], ["Tucker Kraft", "TE", "GB"], ["Jordan Love", "QB", "GB"], ["Bo Melton", "WR", "GB"], ["Skyy Moore", "WR", "GB"], ["Coleman Owen", "WR", "GB"], ["Mark Redman", "TE", "GB"], ["Tyrod Taylor", "QB", "GB"], ["Trey Smack", "K", "GB"], ["Lewis Bond", "WR", "HOU"], ["Kayshon Boutte", "WR", "HOU"], ["Nico Collins", "WR", "HOU"], ["Emari Demercado", "RB", "HOU"], ["Marvin Harrison Jr.", "WR", "HOU"], ["Brevin Jordan", "TE", "HOU"], ["Jawhar Jordan", "RB", "HOU"], ["Marlin Klein", "TE", "HOU"], ["Woody Marks", "RB", "HOU"], ["Davis Mills", "QB", "HOU"], ["C.J. Stroud", "QB", "HOU"], ["Ka'imi Fairbairn", "K", "HOU"], ["Davon Booth", "RB", "IND"], ["Pharaoh Brown", "TE", "IND"], ["Harrison Bryant", "TE", "IND"], ["Shane Buechele", "QB", "IND"], ["Deion Burks", "WR", "IND"], ["Ashton Dulin", "WR", "IND"], ["DJ Giddens", "RB", "IND"], ["Anthony Gould", "WR", "IND"], ["Riley Leonard", "QB", "IND"], ["Seth McGowan", "RB", "IND"], ["Laquon Treadwell", "WR", "IND"], ["Spencer Shrader", "K", "IND"], ["Ameer Abdullah", "RB", "JAX"], ["LeQuint Allen Jr.", "RB", "JAX"], ["Nate Boerkircher", "TE", "JAX"], ["Josh Cameron", "WR", "JAX"], ["J.K. Dobbins", "RB", "JAX"], ["Quinn Ewers", "QB", "JAX"], ["Travis Hunter", "WR", "JAX"], ["Tanner Koziol", "TE", "JAX"], ["Trevor Lawrence", "QB", "JAX"], ["Jakobi Meyers", "WR", "JAX"], ["Brian Thomas Jr.", "WR", "JAX"], ["Cam Little", "K", "JAX"], ["Cyrus Allen", "WR", "KC"], ["Andrew Armstrong", "WR", "KC"], ["Jake Briningstool", "TE", "KC"], ["Josh Downs", "WR", "KC"], ["Justin Fields", "QB", "KC"], ["John FitzPatrick", "TE", "KC"], ["Emmett Johnson", "RB", "KC"], ["Patrick Mahomes", "QB", "KC"], ["Jaydn Ott", "RB", "KC"], ["Rashee Rice", "WR", "KC"], ["Kenneth Walker III", "RB", "KC"], ["Harrison Butker", "K", "KC"], ["Jack Bech", "WR", "LV"], ["Malik Benson", "WR", "LV"], ["Brock Bowers", "TE", "LV"], ["Roman Hemby", "RB", "LV"], ["Ashton Jeanty", "RB", "LV"], ["Dylan Laube", "RB", "LV"], ["Michael Mayer", "TE", "LV"], ["Fernando Mendoza", "QB", "LV"], ["Jalen Nailor", "WR", "LV"], ["Aidan O'Connell", "QB", "LV"], ["Deven Thompkins", "WR", "LV"], ["Matt Gay", "K", "LV"], ["Jake Browning", "QB", "LAC"], ["Derius Davis", "WR", "LAC"], ["Oronde Gadsden", "TE", "LAC"], ["Luke Grimm", "WR", "LAC"], ["Omarion Hampton", "RB", "LAC"], ["Tre' Harris", "WR", "LAC"], ["Justin Herbert", "QB", "LAC"], ["Patrick Herbert", "TE", "LAC"], ["Amar Johnson", "RB", "LAC"], ["Quentin Johnston", "WR", "LAC"], ["Jaleel McLaughlin", "RB", "LAC"], ["Cameron Dicker", "K", "LAC"], ["Tutu Atwell", "WR", "LAR"], ["Stetson Bennett IV", "QB", "LAR"], ["Blake Corum", "RB", "LAR"], ["CJ Daniels", "WR", "LAR"], ["Tyler Higbee", "TE", "LAR"], ["Max Klare", "TE", "LAR"], ["Konata Mumpfield", "WR", "LAR"], ["Brennan Presley", "WR", "LAR"], ["Ronnie Rivers", "RB", "LAR"], ["Ty Simpson", "QB", "LAR"], ["Kyren Williams", "RB", "LAR"], ["Joshua Karty", "K", "LAR"], ["Kaytron Allen", "RB", "MIA"], ["Chris Bell", "WR", "MIA"], ["Kevin Coleman Jr.", "WR", "MIA"], ["Brady Cook", "QB", "MIA"], ["Caleb Douglas", "WR", "MIA"], ["Greg Dulcich", "TE", "MIA"], ["Ollie Gordon II", "RB", "MIA"], ["Justin Joly", "TE", "MIA"], ["Kyle McCord", "QB", "MIA"], ["Jalen Reagor", "WR", "MIA"], ["Carlos Washington Jr.", "RB", "MIA"], ["Daniel Carlson", "K", "MIA"], ["Gavin Bartholomew", "TE", "MIN"], ["Max Brosmer", "QB", "MIN"], ["Kirk Cousins", "QB", "MIN"], ["Devin Culp", "TE", "MIN"], ["DeeJay Dallas", "RB", "MIN"], ["Tai Felton", "WR", "MIN"], ["Justin Jefferson", "WR", "MIN"], ["Jeshaun Jones", "WR", "MIN"], ["Aaron Jones Sr.", "RB", "MIN"], ["Jordan Mason", "RB", "MIN"], ["Myles Price", "WR", "MIN"], ["Will Reichard", "K", "MIN"], ["Efton Chism III", "WR", "NE"], ["Tommy DeVito", "QB", "NE"], ["Romeo Doubs", "WR", "NE"], ["DeMario Douglas", "WR", "NE"], ["Hunter Henry", "TE", "NE"], ["Mack Hollins", "WR", "NE"], ["Corey Kiner", "RB", "NE"], ["Lan Larison", "RB", "NE"], ["Cameron Latu", "TE", "NE"], ["Drake Maye", "QB", "NE"], ["Rhamondre Stevenson", "RB", "NE"], ["Andy Borregales", "K", "NE"], ["Barion Brown", "WR", "NO"], ["Oscar Delp", "TE", "NO"], ["Audric Estime", "RB", "NO"], ["Travis Etienne Jr.", "RB", "NO"], ["Noah Fant", "TE", "NO"], ["Alvin Kamara", "RB", "NO"], ["Bryce Lance", "WR", "NO"], ["Jalen Moreno-Cropper", "WR", "NO"], ["Chris Olave", "WR", "NO"], ["Spencer Rattler", "QB", "NO"], ["Tyler Shough", "QB", "NO"], ["Charlie Smyth", "K", "NO"], ["Dalen Cambre", "WR", "NYG"], ["Thomas Fidone II", "TE", "NYG"], ["Malachi Fields", "WR", "NYG"], ["Xavier Gipson", "WR", "NYG"], ["Jake Haener", "QB", "NYG"], ["Jalin Hyatt", "WR", "NYG"], ["Theo Johnson", "TE", "NYG"], ["Phil Mafah", "RB", "NYG"], ["J.J. McCarthy", "QB", "NYG"], ["Cam Skattebo", "RB", "NYG"], ["Tyrone Tracy Jr.", "RB", "NYG"], ["Dominic Zvada", "K", "NYG"], ["Braelon Allen", "RB", "NYJ"], ["Omar Cooper Jr.", "WR", "NYJ"], ["Isaiah Davis", "RB", "NYJ"], ["Breece Hall", "RB", "NYJ"], ["Cade Klubnik", "QB", "NYJ"], ["Will Levis", "QB", "NYJ"], ["Malik McClain", "WR", "NYJ"], ["Adonai Mitchell", "WR", "NYJ"], ["Tim Patrick", "WR", "NYJ"], ["Jeremy Ruckert", "TE", "NYJ"], ["Kenyon Sadiq", "TE", "NYJ"], ["Jason Sanders", "K", "NYJ"], ["Saquon Barkley", "RB", "PHI"], ["Tank Bigsby", "RB", "PHI"], ["Grant Calcaterra", "TE", "PHI"], ["Darius Cooper", "WR", "PHI"], ["Britain Covey", "WR", "PHI"], ["AJ Dillon", "RB", "PHI"], ["Zach Ertz", "TE", "PHI"], ["Makai Lemon", "WR", "PHI"], ["Tanner McKee", "QB", "PHI"], ["Joe Milton III", "QB", "PHI"], ["Elijah Moore", "WR", "PHI"], ["Jake Elliott", "K", "PHI"], ["Drew Allar", "QB", "PIT"], ["Germie Bernard", "WR", "PIT"], ["Rico Dowdle", "RB", "PIT"], ["Pat Freiermuth", "TE", "PIT"], ["Eli Heidenreich", "RB", "PIT"], ["Travis Homer", "RB", "PIT"], ["Will Howard", "QB", "PIT"], ["Max Hurleman", "WR", "PIT"], ["DK Metcalf", "WR", "PIT"], ["Michael Pittman Jr.", "WR", "PIT"], ["Robert Tonyan", "TE", "PIT"], ["Chris Boswell", "K", "PIT"], ["Keenan Allen", "WR", "SF"], ["Kaelon Black", "RB", "SF"], ["Brandin Cooks", "WR", "SF"], ["Jacob Cowing", "WR", "SF"], ["Mike Evans", "WR", "SF"], ["Luke Farrell", "TE", "SF"], ["Jordan James", "RB", "SF"], ["Mac Jones", "QB", "SF"], ["George Kittle", "TE", "SF"], ["Christian McCaffrey", "RB", "SF"], ["Brock Purdy", "QB", "SF"], ["Eddy Pineiro", "K", "SF"], ["AJ Barner", "TE", "SEA"], ["Zach Charbonnet", "RB", "SEA"], ["Irv Charles", "WR", "SEA"], ["Sam Darnold", "QB", "SEA"], ["Montorie Foster Jr.", "WR", "SEA"], ["Tory Horton", "WR", "SEA"], ["Velus Jones Jr.", "RB", "SEA"], ["Nick Kallerup", "TE", "SEA"], ["Cooper Kupp", "WR", "SEA"], ["Jalen Milroe", "QB", "SEA"], ["Emanuel Wilson", "RB", "SEA"], ["Jason Myers", "K", "SEA"], ["Jalon Daniels", "QB", "TB"], ["Payne Durham", "TE", "TB"], ["Emeka Egbuka", "WR", "TB"], ["Chris Godwin Jr.", "WR", "TB"], ["Ted Hurst III", "WR", "TB"], ["Bucky Irving", "RB", "TB"], ["Kameron Johnson", "WR", "TB"], ["Ko Kieft", "TE", "TB"], ["Baker Mayfield", "QB", "TB"], ["Sean Tucker", "RB", "TB"], ["Josh Williams", "RB", "TB"], ["Chase McLaughlin", "K", "TB"], ["Elic Ayomanor", "WR", "TEN"], ["Daniel Bellinger", "TE", "TEN"], ["Michael Carter", "RB", "TEN"], ["Julius Chestnut", "RB", "TEN"], ["Chimere Dike", "WR", "TEN"], ["Kylen Granson", "TE", "TEN"], ["Kalel Mullings", "RB", "TEN"], ["K.J. Osborn", "WR", "TEN"], ["Xavier Restrepo", "WR", "TEN"], ["Mitchell Trubisky", "QB", "TEN"], ["Cam Ward", "QB", "TEN"], ["Joey Slye", "K", "TEN"], ["John Bates", "TE", "WSH"], ["Jaden Bradley", "WR", "WSH"], ["Dyami Brown", "WR", "WSH"], ["Treylon Burks", "WR", "WSH"], ["Jacory Croskey-Merritt", "RB", "WSH"], ["Jayden Daniels", "QB", "WSH"], ["Nick DeGennaro", "WR", "WSH"], ["Austin Ekeler", "RB", "WSH"], ["Robert Henry Jr.", "RB", "WSH"], ["Athan Kaliakmanis", "QB", "WSH"], ["Chig Okonkwo", "TE", "WSH"], ["Drew Stevens", "K", "WSH"], ["Arizona Cardinals D/ST", "DST", "ARI"], ["Atlanta Falcons D/ST", "DST", "ATL"], ["Baltimore Ravens D/ST", "DST", "BAL"], ["Buffalo Bills D/ST", "DST", "BUF"], ["Carolina Panthers D/ST", "DST", "CAR"], ["Chicago Bears D/ST", "DST", "CHI"], ["Cincinnati Bengals D/ST", "DST", "CIN"], ["Cleveland Browns D/ST", "DST", "CLE"], ["Dallas Cowboys D/ST", "DST", "DAL"], ["Denver Broncos D/ST", "DST", "DEN"], ["Detroit Lions D/ST", "DST", "DET"], ["Green Bay Packers D/ST", "DST", "GB"], ["Houston Texans D/ST", "DST", "HOU"], ["Indianapolis Colts D/ST", "DST", "IND"], ["Jacksonville Jaguars D/ST", "DST", "JAX"], ["Kansas City Chiefs D/ST", "DST", "KC"], ["Las Vegas Raiders D/ST", "DST", "LV"], ["Los Angeles Chargers D/ST", "DST", "LAC"], ["Los Angeles Rams D/ST", "DST", "LAR"], ["Miami Dolphins D/ST", "DST", "MIA"], ["Minnesota Vikings D/ST", "DST", "MIN"], ["New England Patriots D/ST", "DST", "NE"], ["New Orleans Saints D/ST", "DST", "NO"], ["New York Giants D/ST", "DST", "NYG"], ["New York Jets D/ST", "DST", "NYJ"], ["Philadelphia Eagles D/ST", "DST", "PHI"], ["Pittsburgh Steelers D/ST", "DST", "PIT"], ["San Francisco 49ers D/ST", "DST", "SF"], ["Seattle Seahawks D/ST", "DST", "SEA"], ["Tampa Bay Buccaneers D/ST", "DST", "TB"], ["Tennessee Titans D/ST", "DST", "TEN"], ["Washington Commanders D/ST", "DST", "WSH"]];
let playerPoolCache = null; // { at, players, source }
async function getPlayerPool() {
  if (playerPoolCache && Date.now() - playerPoolCache.at < 12 * 3600000) return playerPoolCache;
  try {
    const teamsData = await fetchJson(
      'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams');
    const teams = teamsData.sports[0].leagues[0].teams.map(t => t.team);
    const players = [];
    for (let i = 0; i < teams.length; i += 8) {
      const batch = teams.slice(i, i + 8).map(async t => {
        try {
          const d = await fetchJson(
            'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/' + t.id + '/roster');
          const out = [];
          for (const grp of d.athletes || []) {
            for (const a of grp.items || []) {
              let pos = (a.position && a.position.abbreviation) || '';
              if (pos === 'PK') pos = 'K';
              if (['QB', 'RB', 'WR', 'TE', 'K'].includes(pos)) {
                out.push({ key: 'espn:' + a.id, name: a.displayName, position: pos, team: t.abbreviation });
              }
            }
          }
          return out;
        } catch (e) { return []; }
      });
      for (const list of await Promise.all(batch)) players.push(...list);
    }
    for (const t of teams) {
      players.push({ key: 'dst:' + t.abbreviation, name: t.displayName + ' D/ST', position: 'DST', team: t.abbreviation });
    }
    if (players.length < 200) throw new Error('roster fetch too small');
    playerPoolCache = { at: Date.now(), players, source: 'Live ESPN rosters' };
  } catch (e) {
    playerPoolCache = {
      at: Date.now(),
      players: PLAYER_SEED.map(p => ({
        key: 'seed:' + p[0] + '|' + p[1], name: p[0], position: p[1], team: p[2],
      })),
      source: 'Built-in player list (live rosters unavailable)',
    };
  }
  return playerPoolCache;
}

function fantasyTeams(leagueId) {
  return db.prepare(
    `SELECT t.*, u.display_name FROM fantasy_teams t
     JOIN users u ON u.id = t.user_id WHERE t.league_id = ?
     ORDER BY COALESCE(t.draft_slot, 999), t.id`).all(leagueId);
}
function draftState(league) {
  const teams = fantasyTeams(league.id).filter(t => t.draft_slot);
  const picks = db.prepare('SELECT * FROM fantasy_picks WHERE league_id = ? ORDER BY pick_no')
    .all(league.id);
  const teamCount = teams.length;
  const totalPicks = teamCount * FANTASY_ROUNDS;
  let onClock = null, round = null;
  if (league.status === 'drafting' && teamCount && picks.length < totalPicks) {
    const pickNo = picks.length + 1;
    round = Math.ceil(pickNo / teamCount);
    const idxInRound = (pickNo - 1) % teamCount;
    const slot = round % 2 === 1 ? idxInRound + 1 : teamCount - idxInRound;
    onClock = teams.find(t => t.draft_slot === slot) || null;
  }
  return { teams, picks, onClock, round, totalPicks, done: teamCount > 0 && picks.length >= totalPicks };
}
/* Round-robin matchups (circle method). Returns weeks of [teamA, teamB]. */
function roundRobin(teamIds) {
  const ids = teamIds.slice();
  if (ids.length % 2 === 1) ids.push(null); // bye
  const n = ids.length;
  const weeks = [];
  let arr = ids.slice();
  for (let w = 0; w < n - 1; w++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i], b = arr[n - 1 - i];
      if (a != null && b != null) pairs.push([a, b]);
    }
    weeks.push(pairs);
    arr = [arr[0], arr[n - 1], ...arr.slice(1, n - 1)];
  }
  return weeks;
}
function fantasyDetail(league, viewer) {
  const admin = viewer && viewer.admin;
  const { teams, picks, onClock, round, totalPicks, done } = draftState(league);
  const allTeams = fantasyTeams(league.id);
  const scores = db.prepare('SELECT * FROM fantasy_scores WHERE league_id = ?').all(league.id);
  const scoreOf = (teamId, week) => {
    const s = scores.find(x => x.team_id === teamId && x.week === week);
    return s ? s.points : null;
  };
  const orderedIds = teams.map(t => t.id);
  const schedule = orderedIds.length >= 2 ? roundRobin(orderedIds) : [];
  const matchups = schedule.map((pairs, i) => ({
    week: i + 1,
    games: pairs.map(([a, b]) => ({
      homeTeamId: a, awayTeamId: b,
      homePoints: scoreOf(a, i + 1), awayPoints: scoreOf(b, i + 1),
    })),
  }));
  const standings = allTeams.map(t => {
    let wins = 0, losses = 0, ties = 0, pf = 0;
    for (const m of matchups) {
      for (const g of m.games) {
        if (g.homePoints == null || g.awayPoints == null) continue;
        if (g.homeTeamId === t.id) {
          pf += g.homePoints;
          if (g.homePoints > g.awayPoints) wins++;
          else if (g.homePoints < g.awayPoints) losses++;
          else ties++;
        } else if (g.awayTeamId === t.id) {
          pf += g.awayPoints;
          if (g.awayPoints > g.homePoints) wins++;
          else if (g.awayPoints < g.homePoints) losses++;
          else ties++;
        }
      }
    }
    return { teamId: t.id, wins, losses, ties, pointsFor: Math.round(pf * 100) / 100 };
  }).sort((a, b) => (b.wins - a.wins) || (b.pointsFor - a.pointsFor));
  const myTeam = viewer && viewer.user
    ? allTeams.find(t => t.user_id === viewer.user.id) : null;
  return {
    id: league.id, name: league.name, teamCount: league.team_count,
    entryFee: league.entry_fee, draftNote: league.draft_note,
    status: league.status, pot: allTeams.length * league.entry_fee,
    slots: FANTASY_SLOTS, rounds: FANTASY_ROUNDS,
    teams: allTeams.map(t => ({
      id: t.id, teamName: t.team_name, owner: t.display_name,
      draftSlot: t.draft_slot,
      mine: !!(viewer && viewer.user && viewer.user.id === t.user_id),
      paid: (admin || (viewer && viewer.user && viewer.user.id === t.user_id)) ? !!t.paid : undefined,
      payMethod: admin ? t.pay_method : undefined,
      roster: picks.filter(p => p.team_id === t.id).map(p => ({
        key: p.player_key, name: p.player_name, position: p.position,
        team: p.nfl_team, pickNo: p.pick_no,
      })),
    })),
    draft: {
      onClockTeamId: onClock ? onClock.id : null,
      onClockName: onClock ? onClock.team_name : null,
      round, pickNo: picks.length + 1, totalPicks, done,
      recentPicks: picks.slice(-12).reverse().map(p => {
        const t = allTeams.find(x => x.id === p.team_id);
        return { pickNo: p.pick_no, teamName: t ? t.team_name : '',
                 playerName: p.player_name, position: p.position, team: p.nfl_team };
      }),
    },
    myTeamId: myTeam ? myTeam.id : null,
    matchups, standings,
  };
}

async function handleContests(req, res, url, parts, body, user, admin) {
  const method = req.method;
  const isContestPath = ['pickem', 'parlay', 'fantasy'].includes(parts[1]) ||
    (parts[1] === 'admin' && ['pickem', 'parlay', 'fantasy'].includes(parts[2]));
  if (!isContestPath) return false;
  const adminPath = parts[1] === 'admin';
  const kind = adminPath ? parts[2] : parts[1];
  const rest = adminPath ? parts.slice(3) : parts.slice(2);
  if (adminPath && !admin) { sendJson(res, 401, { error: 'House sign-in required.' }); return true; }
  if (!adminPath && !user && !admin) { sendJson(res, 401, { error: 'Sign in first.' }); return true; }

  /* ---------- Pick'em & Parlay ---------- */
  if (kind === 'pickem' || kind === 'parlay') {
    if (!adminPath && rest.length === 0 && method === 'GET') {
      const contests = db.prepare(
        'SELECT * FROM contests WHERE kind = ? ORDER BY id DESC').all(kind);
      sendJson(res, 200, { contests: contests.map(c => contestDetail(c, { user, admin })) });
      return true;
    }
    if (adminPath && rest.length === 0 && method === 'POST') {
      const entryFee = Math.max(0, parseInt(body.entryFee, 10) || 10);
      let picksRequired = 0;
      if (kind === 'parlay') {
        picksRequired = Math.min(5, Math.max(3, parseInt(body.picksRequired, 10) || 3));
      }
      let games, weekLabel, seasonType = 2, week = null;
      if (Array.isArray(body.games) && body.games.length) {
        // Manual games (house-set lines) — also the fallback if ESPN is down.
        games = body.games.map(g => ({
          espnId: g.espnId || null,
          away: cleanText(g.away, 60), home: cleanText(g.home, 60),
          startTime: new Date(g.startTime).toISOString(),
          spread: g.spread != null && g.spread !== '' ? Number(g.spread) : null,
          spreadSource: g.spread != null && g.spread !== '' ? 'House-set line' : '',
          awayScore: null, homeScore: null, final: 0, state: 'pre',
        })).filter(g => g.away && g.home && !isNaN(new Date(g.startTime).getTime()));
        weekLabel = cleanText(body.weekLabel, 40) || 'Custom slate';
      } else {
        const wantWeek = parseInt(body.week, 10) || null;
        seasonType = parseInt(body.seasonType, 10) || 2;
        let fetched;
        try { fetched = await fetchNflWeek(seasonType, wantWeek); }
        catch (e) {
          sendJson(res, 502, { error: 'Could not load NFL games from ESPN right now. Try again in a minute.' });
          return true;
        }
        seasonType = fetched.seasonType; week = fetched.week;
        const now = Date.now();
        games = fetched.games.filter(g => new Date(g.startTime).getTime() > now);
        weekLabel = (seasonType === 3
          ? ['Wild Card', 'Divisional Round', 'Conference Championship', 'Super Bowl'][week - 1] || 'Playoffs'
          : 'Week ' + week);
      }
      if (!games.length) {
        sendJson(res, 400, { error: 'No upcoming games found for that week.' });
        return true;
      }
      if (kind === 'parlay' && games.length < picksRequired) {
        sendJson(res, 400, { error: 'Not enough games for a ' + picksRequired + '-pick parlay.' });
        return true;
      }
      games.sort((a, b) => a.startTime < b.startTime ? -1 : 1);
      const title = cleanText(body.title, 80) ||
        (kind === 'pickem' ? 'Pick\'em Ticket — ' + weekLabel
                           : picksRequired + '-Pick Parlay Contest — ' + weekLabel);
      const info = db.prepare(
        `INSERT INTO contests (kind, title, week_label, season_type, week, entry_fee,
                               picks_required, status, lock_time, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`)
        .run(kind, title, weekLabel, seasonType, week, entryFee, picksRequired,
             games[0].startTime, Date.now());
      const contestId = Number(info.lastInsertRowid);
      const ins = db.prepare(
        `INSERT INTO contest_games (contest_id, espn_id, away, home, start_time,
                                    spread, spread_source, away_score, home_score, final)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const g of games) {
        ins.run(contestId, g.espnId, g.away, g.home, g.startTime, g.spread,
                g.spreadSource, g.awayScore, g.homeScore, g.final);
      }
      broadcast({ type: 'contest', kind, contestId });
      const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
      sendJson(res, 201, { ok: true, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    const contestId = parseInt(rest[0], 10);
    const contest = Number.isInteger(contestId)
      ? db.prepare('SELECT * FROM contests WHERE id = ? AND kind = ?').get(contestId, kind)
      : null;
    if (!contest) { sendJson(res, 404, { error: 'Contest not found.' }); return true; }
    const action = rest[1];

    if (!adminPath && rest.length === 1 && method === 'GET') {
      sendJson(res, 200, { contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (!adminPath && action === 'enter' && method === 'POST') {
      if (!user) { sendJson(res, 401, { error: 'Sign up or sign in to enter.' }); return true; }
      const games = contestGames(contest.id);
      const byId = {}; for (const g of games) byId[g.id] = g;
      const picks = Array.isArray(body.picks) ? body.picks : [];
      const clean = [];
      const seenGames = new Set();
      for (const p of picks) {
        const gid = parseInt(p.gameId, 10);
        if (!byId[gid] || seenGames.has(gid)) continue;
        if (p.pick !== 'away' && p.pick !== 'home') continue;
        seenGames.add(gid);
        clean.push({ gameId: gid, pick: p.pick });
      }
      if (kind === 'pickem' && clean.length !== games.length) {
        sendJson(res, 400, { error: 'Pick a winner for every game (' + games.length + ' games).' });
        return true;
      }
      if (kind === 'parlay' && clean.length !== contest.picks_required) {
        sendJson(res, 400, { error: 'Pick exactly ' + contest.picks_required + ' teams against the spread.' });
        return true;
      }
      // Lock rules: pick'em locks at first kickoff of the slate;
      // parlay locks at the earliest kickoff among your picked games.
      const now = Date.now();
      if (contest.status !== 'open') {
        sendJson(res, 409, { error: 'This contest is locked.' }); return true;
      }
      if (kind === 'pickem') {
        if (contest.lock_time && new Date(contest.lock_time).getTime() <= now) {
          sendJson(res, 409, { error: 'Picks locked at first kickoff.' }); return true;
        }
      } else {
        const earliest = Math.min(...clean.map(p => new Date(byId[p.gameId].start_time).getTime()));
        if (earliest <= now) {
          sendJson(res, 409, { error: 'One of your picked games has already kicked off.' });
          return true;
        }
      }
      let tiebreaker = null;
      if (kind === 'pickem') {
        tiebreaker = parseInt(body.tiebreaker, 10);
        if (!Number.isInteger(tiebreaker) || tiebreaker < 0 || tiebreaker > 200) {
          sendJson(res, 400, { error: 'Enter your Monday-night total-points tiebreaker.' });
          return true;
        }
      }
      const existing = db.prepare(
        'SELECT * FROM contest_entries WHERE contest_id = ? AND user_id = ?')
        .get(contest.id, user.id);
      let entryId;
      if (existing) {
        entryId = existing.id;
        db.prepare('UPDATE contest_entries SET tiebreaker = ? WHERE id = ?')
          .run(tiebreaker, entryId);
        db.prepare('DELETE FROM contest_picks WHERE entry_id = ?').run(entryId);
      } else {
        const info = db.prepare(
          `INSERT INTO contest_entries (contest_id, user_id, tiebreaker, created_at)
           VALUES (?, ?, ?, ?)`).run(contest.id, user.id, tiebreaker, now);
        entryId = Number(info.lastInsertRowid);
      }
      const ins = db.prepare(
        'INSERT INTO contest_picks (entry_id, game_id, pick) VALUES (?, ?, ?)');
      for (const p of clean) ins.run(entryId, p.gameId, p.pick);
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, existing ? 200 : 201,
        { ok: true, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (adminPath && action === 'score' && method === 'POST') {
      const gameId = parseInt(body.gameId, 10);
      const game = db.prepare(
        'SELECT * FROM contest_games WHERE id = ? AND contest_id = ?').get(gameId, contest.id);
      if (!game) { sendJson(res, 404, { error: 'Game not found.' }); return true; }
      const awayScore = parseInt(body.awayScore, 10);
      const homeScore = parseInt(body.homeScore, 10);
      if (!Number.isInteger(awayScore) || !Number.isInteger(homeScore) ||
          awayScore < 0 || homeScore < 0 || awayScore > 200 || homeScore > 200) {
        sendJson(res, 400, { error: 'Enter valid final scores.' }); return true;
      }
      db.prepare(
        'UPDATE contest_games SET away_score = ?, home_score = ?, final = 1 WHERE id = ?')
        .run(awayScore, homeScore, gameId);
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, 200, { ok: true, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (adminPath && action === 'pull-finals' && method === 'POST') {
      if (!contest.week) {
        sendJson(res, 400, { error: 'Custom slate — enter final scores manually.' });
        return true;
      }
      let fetched;
      try { fetched = await fetchNflWeek(contest.season_type, contest.week); }
      catch (e) {
        sendJson(res, 502, { error: 'Could not reach ESPN. Enter scores manually.' });
        return true;
      }
      const byEspn = {};
      for (const g of fetched.games) byEspn[g.espnId] = g;
      let updated = 0;
      for (const g of contestGames(contest.id)) {
        const f = g.espn_id && byEspn[g.espn_id];
        if (f && f.final) {
          db.prepare(
            'UPDATE contest_games SET away_score = ?, home_score = ?, final = 1 WHERE id = ?')
            .run(f.awayScore, f.homeScore, g.id);
          updated++;
        }
      }
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, 200, { ok: true, updated, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (adminPath && action === 'spread' && method === 'POST') {
      const gameId = parseInt(body.gameId, 10);
      const game = db.prepare(
        'SELECT * FROM contest_games WHERE id = ? AND contest_id = ?').get(gameId, contest.id);
      if (!game) { sendJson(res, 404, { error: 'Game not found.' }); return true; }
      const spread = Number(body.spread);
      if (!Number.isFinite(spread) || Math.abs(spread) > 60) {
        sendJson(res, 400, { error: 'Enter a valid home-team spread (e.g. -3.5 or +7).' });
        return true;
      }
      db.prepare(
        "UPDATE contest_games SET spread = ?, spread_source = 'House-set line' WHERE id = ?")
        .run(spread, gameId);
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, 200, { ok: true, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (adminPath && action === 'payment' && method === 'POST') {
      const entryId = parseInt(body.entryId, 10);
      const entry = db.prepare(
        'SELECT * FROM contest_entries WHERE id = ? AND contest_id = ?').get(entryId, contest.id);
      if (!entry) { sendJson(res, 404, { error: 'Entry not found.' }); return true; }
      const paid = body.paid ? 1 : 0;
      const methodNote = cleanText(body.method, 30);
      if (paid && /^cash$/i.test(methodNote)) {
        sendJson(res, 400, { error: 'Cash is not accepted. Use Cash App, Zelle, or another electronic method.' });
        return true;
      }
      db.prepare('UPDATE contest_entries SET paid = ?, pay_method = ? WHERE id = ?')
        .run(paid, paid ? methodNote : '', entryId);
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, 200, { ok: true, contest: contestDetail(contest, { user, admin }) });
      return true;
    }

    if (adminPath && (action === 'lock' || action === 'reopen' || action === 'delete') && method === 'POST') {
      if (action === 'delete') {
        const entries = db.prepare('SELECT id FROM contest_entries WHERE contest_id = ?').all(contest.id);
        for (const e of entries) db.prepare('DELETE FROM contest_picks WHERE entry_id = ?').run(e.id);
        db.prepare('DELETE FROM contest_entries WHERE contest_id = ?').run(contest.id);
        db.prepare('DELETE FROM contest_games WHERE contest_id = ?').run(contest.id);
        db.prepare('DELETE FROM contests WHERE id = ?').run(contest.id);
      } else {
        db.prepare('UPDATE contests SET status = ? WHERE id = ?')
          .run(action === 'lock' ? 'locked' : 'open', contest.id);
      }
      broadcast({ type: 'contest', kind, contestId: contest.id });
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 404, { error: 'Not found.' });
    return true;
  }

  /* ---------- Fantasy league ---------- */
  if (kind === 'fantasy') {
    if (!adminPath && rest[0] === 'players' && method === 'GET') {
      const pool = await getPlayerPool();
      const leagueId = parseInt(url.searchParams.get('leagueId'), 10);
      let players = pool.players;
      let drafted = new Set();
      if (Number.isInteger(leagueId)) {
        drafted = new Set(db.prepare(
          'SELECT player_key FROM fantasy_picks WHERE league_id = ?')
          .all(leagueId).map(r => r.player_key));
        const custom = db.prepare(
          'SELECT * FROM fantasy_custom_players WHERE league_id = ?').all(leagueId);
        players = players.concat(custom.map(c => ({
          key: 'custom:' + c.id, name: c.player_name, position: c.position, team: c.nfl_team,
        })));
      }
      const q = String(url.searchParams.get('q') || '').toLowerCase();
      const pos = String(url.searchParams.get('pos') || '').toUpperCase();
      const out = players
        .filter(p => !drafted.has(p.key))
        .filter(p => !pos || p.position === pos)
        .filter(p => !q || p.name.toLowerCase().includes(q))
        .slice(0, 120);
      sendJson(res, 200, { players: out, source: pool.source, total: players.length });
      return true;
    }
    if (!adminPath && rest.length === 0 && method === 'GET') {
      const leagues = db.prepare('SELECT * FROM fantasy_leagues ORDER BY id DESC').all();
      sendJson(res, 200, { leagues: leagues.map(l => fantasyDetail(l, { user, admin })) });
      return true;
    }
    if (adminPath && rest.length === 0 && method === 'POST') {
      const name = cleanText(body.name, 60) || 'Cream City Fantasy League';
      const teamCount = Math.min(16, Math.max(4, parseInt(body.teamCount, 10) || 8));
      const entryFee = Math.max(0, parseInt(body.entryFee, 10) || 25);
      const info = db.prepare(
        `INSERT INTO fantasy_leagues (name, team_count, entry_fee, draft_note, status, created_at)
         VALUES (?, ?, ?, ?, 'joining', ?)`)
        .run(name, teamCount, entryFee, cleanText(body.draftNote, 120), Date.now());
      const league = db.prepare('SELECT * FROM fantasy_leagues WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      broadcast({ type: 'fantasy', leagueId: league.id });
      sendJson(res, 201, { ok: true, league: fantasyDetail(league, { user, admin }) });
      return true;
    }

    const leagueId = parseInt(rest[0], 10);
    const league = Number.isInteger(leagueId)
      ? db.prepare('SELECT * FROM fantasy_leagues WHERE id = ?').get(leagueId) : null;
    if (!league) { sendJson(res, 404, { error: 'League not found.' }); return true; }
    const action = rest[1];

    if (!adminPath && rest.length === 1 && method === 'GET') {
      sendJson(res, 200, { league: fantasyDetail(league, { user, admin }) });
      return true;
    }
    if (!adminPath && action === 'join' && method === 'POST') {
      if (!user) { sendJson(res, 401, { error: 'Sign up or sign in to join.' }); return true; }
      if (league.status !== 'joining') {
        sendJson(res, 409, { error: 'This league is no longer taking teams.' }); return true;
      }
      const teamName = cleanText(body.teamName, 40);
      if (!teamName) { sendJson(res, 400, { error: 'Enter your team name.' }); return true; }
      const existing = db.prepare(
        'SELECT * FROM fantasy_teams WHERE league_id = ? AND user_id = ?').get(league.id, user.id);
      if (existing) { sendJson(res, 409, { error: 'You already have a team in this league.' }); return true; }
      const count = db.prepare('SELECT COUNT(*) AS n FROM fantasy_teams WHERE league_id = ?')
        .get(league.id).n;
      if (count >= league.team_count) {
        sendJson(res, 409, { error: 'This league is full.' }); return true;
      }
      db.prepare(
        `INSERT INTO fantasy_teams (league_id, user_id, team_name, created_at)
         VALUES (?, ?, ?, ?)`).run(league.id, user.id, teamName, Date.now());
      broadcast({ type: 'fantasy', leagueId: league.id });
      sendJson(res, 201, { ok: true, league: fantasyDetail(league, { user, admin }) });
      return true;
    }
    if (adminPath && action === 'start-draft' && method === 'POST') {
      const teams = fantasyTeams(league.id);
      if (teams.length < 4) {
        sendJson(res, 400, { error: 'Need at least 4 teams to draft (have ' + teams.length + ').' });
        return true;
      }
      if (league.status === 'drafting' || league.status === 'active') {
        sendJson(res, 409, { error: 'Draft already started.' }); return true;
      }
      // Randomize draft order unless admin asks to keep join order.
      const order = teams.slice();
      if (!body.keepOrder) {
        for (let i = order.length - 1; i > 0; i--) {
          const j = crypto.randomInt(0, i + 1);
          [order[i], order[j]] = [order[j], order[i]];
        }
      }
      order.forEach((t, i) =>
        db.prepare('UPDATE fantasy_teams SET draft_slot = ? WHERE id = ?').run(i + 1, t.id));
      db.prepare("UPDATE fantasy_leagues SET status = 'drafting' WHERE id = ?").run(league.id);
      broadcast({ type: 'fantasy', leagueId: league.id });
      const fresh = db.prepare('SELECT * FROM fantasy_leagues WHERE id = ?').get(league.id);
      sendJson(res, 200, { ok: true, league: fantasyDetail(fresh, { user, admin }) });
      return true;
    }
    if (!adminPath && action === 'draft-pick' && method === 'POST') {
      const { teams, picks, onClock, done } = draftState(league);
      if (league.status !== 'drafting' || !onClock) {
        sendJson(res, 409, { error: 'Draft is not running.' }); return true;
      }
      const isOnClockUser = user && onClock.user_id === user.id;
      if (!isOnClockUser && !admin) {
        sendJson(res, 403, { error: onClock.team_name + ' is on the clock.' }); return true;
      }
      const key = cleanText(body.playerKey, 80);
      const pool = await getPlayerPool();
      let player = pool.players.find(p => p.key === key);
      if (!player && key.startsWith('custom:')) {
        const c = db.prepare('SELECT * FROM fantasy_custom_players WHERE id = ? AND league_id = ?')
          .get(parseInt(key.slice(7), 10), league.id);
        if (c) player = { key, name: c.player_name, position: c.position, team: c.nfl_team };
      }
      if (!player) { sendJson(res, 400, { error: 'Player not in the pool.' }); return true; }
      const taken = db.prepare(
        'SELECT id FROM fantasy_picks WHERE league_id = ? AND player_key = ?')
        .get(league.id, key);
      if (taken) { sendJson(res, 409, { error: player.name + ' is already drafted.' }); return true; }
      const myPicks = picks.filter(p => p.team_id === onClock.id);
      const posCount = myPicks.filter(p => p.position === player.position).length;
      if (posCount >= (FANTASY_POS_CAPS[player.position] || 6)) {
        sendJson(res, 400, { error: 'Roster limit reached at ' + player.position + '.' });
        return true;
      }
      db.prepare(
        `INSERT INTO fantasy_picks (league_id, team_id, player_key, player_name,
                                    position, nfl_team, pick_no)
         VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(league.id, onClock.id, player.key, player.name, player.position,
             player.team, picks.length + 1);
      const after = draftState(league);
      if (after.done) {
        db.prepare("UPDATE fantasy_leagues SET status = 'active' WHERE id = ?").run(league.id);
      }
      broadcast({ type: 'fantasy', leagueId: league.id });
      const fresh = db.prepare('SELECT * FROM fantasy_leagues WHERE id = ?').get(league.id);
      sendJson(res, 201, { ok: true, league: fantasyDetail(fresh, { user, admin }) });
      return true;
    }
    if (!adminPath && action === 'lineup' && method === 'GET') {
      const week = Math.max(1, parseInt(url.searchParams.get('week'), 10) || 1);
      const myTeam = user ? db.prepare(
        'SELECT * FROM fantasy_teams WHERE league_id = ? AND user_id = ?').get(league.id, user.id)
        : null;
      const rows = myTeam ? db.prepare(
        'SELECT slot, player_key FROM fantasy_lineups WHERE league_id = ? AND team_id = ? AND week = ?')
        .all(league.id, myTeam.id, week) : [];
      sendJson(res, 200, { week, lineup: rows });
      return true;
    }
    if (!adminPath && action === 'lineup' && method === 'POST') {
      if (!user) { sendJson(res, 401, { error: 'Sign in first.' }); return true; }
      const myTeam = db.prepare(
        'SELECT * FROM fantasy_teams WHERE league_id = ? AND user_id = ?').get(league.id, user.id);
      if (!myTeam) { sendJson(res, 403, { error: 'You do not have a team in this league.' }); return true; }
      const week = Math.max(1, Math.min(20, parseInt(body.week, 10) || 1));
      const lineup = body.lineup && typeof body.lineup === 'object' ? body.lineup : {};
      const roster = db.prepare(
        'SELECT * FROM fantasy_picks WHERE league_id = ? AND team_id = ?').all(league.id, myTeam.id);
      const byKey = {}; for (const p of roster) byKey[p.player_key] = p;
      const eligible = slot => pos =>
        slot === 'FLEX' ? ['RB', 'WR', 'TE'].includes(pos)
        : slot.startsWith('RB') ? pos === 'RB'
        : slot.startsWith('WR') ? pos === 'WR'
        : pos === slot;
      const used = new Set();
      const clean = [];
      for (const slot of FANTASY_SLOTS) {
        const key = lineup[slot];
        if (!key) continue;
        const p = byKey[key];
        if (!p) { sendJson(res, 400, { error: 'That player is not on your roster.' }); return true; }
        if (used.has(key)) { sendJson(res, 400, { error: 'A player can only start in one slot.' }); return true; }
        if (!eligible(slot)(p.position)) {
          sendJson(res, 400, { error: p.player_name + ' (' + p.position + ') cannot play ' + slot + '.' });
          return true;
        }
        used.add(key);
        clean.push({ slot, key });
      }
      db.prepare('DELETE FROM fantasy_lineups WHERE league_id = ? AND team_id = ? AND week = ?')
        .run(league.id, myTeam.id, week);
      const ins = db.prepare(
        'INSERT INTO fantasy_lineups (league_id, team_id, week, slot, player_key) VALUES (?, ?, ?, ?, ?)');
      for (const c of clean) ins.run(league.id, myTeam.id, week, c.slot, c.key);
      sendJson(res, 200, { ok: true, week, starters: clean.length });
      return true;
    }
    if (adminPath && action === 'score' && method === 'POST') {
      // Weekly team points are entered by the house (from whatever
      // scoring source the league uses); standings/matchups compute here.
      const teamId = parseInt(body.teamId, 10);
      const week = Math.max(1, Math.min(20, parseInt(body.week, 10) || 1));
      const points = Number(body.points);
      const team = db.prepare(
        'SELECT * FROM fantasy_teams WHERE id = ? AND league_id = ?').get(teamId, league.id);
      if (!team || !Number.isFinite(points) || points < 0 || points > 1000) {
        sendJson(res, 400, { error: 'Pick a team and enter valid points.' }); return true;
      }
      db.prepare(
        `INSERT INTO fantasy_scores (league_id, team_id, week, points) VALUES (?, ?, ?, ?)
         ON CONFLICT(league_id, team_id, week) DO UPDATE SET points = excluded.points`)
        .run(league.id, teamId, week, points);
      broadcast({ type: 'fantasy', leagueId: league.id });
      sendJson(res, 200, { ok: true, league: fantasyDetail(league, { user, admin }) });
      return true;
    }
    if (adminPath && action === 'add-player' && method === 'POST') {
      const name = cleanText(body.name, 60);
      const position = String(body.position || '').toUpperCase();
      if (!name || !['QB', 'RB', 'WR', 'TE', 'K', 'DST'].includes(position)) {
        sendJson(res, 400, { error: 'Enter a player name and position.' }); return true;
      }
      db.prepare(
        'INSERT INTO fantasy_custom_players (league_id, player_name, position, nfl_team) VALUES (?, ?, ?, ?)')
        .run(league.id, name, position, cleanText(body.team, 10).toUpperCase());
      sendJson(res, 201, { ok: true });
      return true;
    }
    if (adminPath && action === 'payment' && method === 'POST') {
      const teamId = parseInt(body.teamId, 10);
      const team = db.prepare(
        'SELECT * FROM fantasy_teams WHERE id = ? AND league_id = ?').get(teamId, league.id);
      if (!team) { sendJson(res, 404, { error: 'Team not found.' }); return true; }
      const paid = body.paid ? 1 : 0;
      const methodNote = cleanText(body.method, 30);
      if (paid && /^cash$/i.test(methodNote)) {
        sendJson(res, 400, { error: 'Cash is not accepted. Use Cash App, Zelle, or another electronic method.' });
        return true;
      }
      db.prepare('UPDATE fantasy_teams SET paid = ?, pay_method = ? WHERE id = ?')
        .run(paid, paid ? methodNote : '', teamId);
      broadcast({ type: 'fantasy', leagueId: league.id });
      sendJson(res, 200, { ok: true, league: fantasyDetail(league, { user, admin }) });
      return true;
    }
    if (adminPath && action === 'delete' && method === 'POST') {
      for (const t of ['fantasy_lineups', 'fantasy_scores', 'fantasy_picks',
                       'fantasy_custom_players', 'fantasy_teams']) {
        db.prepare('DELETE FROM ' + t + ' WHERE league_id = ?').run(league.id);
      }
      db.prepare('DELETE FROM fantasy_leagues WHERE id = ?').run(league.id);
      broadcast({ type: 'fantasy', leagueId: league.id });
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 404, { error: 'Not found.' });
    return true;
  }
  return false;
}



/* ---------------- Slots (PLAY MONEY ONLY) ----------------
 * Fake credits for fun. No real-money wagering, no house payouts,
 * no connection to the payment collector / Zelle / Jim for spins.
 * Balances are server-side per signed-up customer; spins are decided
 * on the server. One bonus (Jango, Dec 15, 2026): three Omegas wins
 * ONE free square on the open board (banked if no board is open).
 * Free squares are marked FREE and never enter owed/collected math. */
db.exec(`
CREATE TABLE IF NOT EXISTS slot_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  balance INTEGER NOT NULL DEFAULT 1000,
  total_spins INTEGER NOT NULL DEFAULT 0,
  total_won INTEGER NOT NULL DEFAULT 0,
  biggest_win INTEGER NOT NULL DEFAULT 0,
  refills INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS free_square_credits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','redeemed','cancelled')),
  board_id INTEGER REFERENCES boards(id),
  claim_id INTEGER REFERENCES claims(id),
  created_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  cancelled_at INTEGER
);
`);
/* Weekly limits (Jango confirmed Dec 15, 2026: "6 spins once a
 * week, house eats the square"). Each player gets 6 spins per week
 * total and can win the Omega free square at most once per week
 * (week starts Monday, America/Chicago). The house absorbs the free
 * square: it is marked FREE and $0 is owed in the collector. */
const SLOT_WEEKLY_SPIN_LIMIT = 6;
const SLOT_WEEKLY_FREE_SQUARE_LIMIT = 1;
db.exec(`
CREATE TABLE IF NOT EXISTS slot_weekly (
  user_id INTEGER NOT NULL REFERENCES users(id),
  week_key TEXT NOT NULL,
  spins INTEGER NOT NULL DEFAULT 0,
  omega_hits INTEGER NOT NULL DEFAULT 0,
  free_square_wins INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, week_key)
);
`);
function slotWeekKey(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short',
  }).formatToParts(now || new Date());
  const get = t => parts.find(x => x.type === t).value;
  const dow = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[get('weekday')];
  const monday = new Date(Date.UTC(+get('year'), +get('month') - 1, +get('day') - dow));
  return monday.toISOString().slice(0, 10);
}
function slotWeekly(userId) {
  const weekKey = slotWeekKey();
  const row = db.prepare(
    'SELECT * FROM slot_weekly WHERE user_id = ? AND week_key = ?'
  ).get(userId, weekKey);
  return {
    weekKey,
    spinsThisWeek: row ? row.spins : 0,
    omegaHitsThisWeek: row ? row.omega_hits : 0,
    freeSquareWinsThisWeek: row ? row.free_square_wins : 0,
    spinLimit: SLOT_WEEKLY_SPIN_LIMIT,
    spinsRemaining: Math.max(0, SLOT_WEEKLY_SPIN_LIMIT - (row ? row.spins : 0)),
    freeSquareLimit: SLOT_WEEKLY_FREE_SQUARE_LIMIT,
    freeSquaresRemaining: Math.max(0, SLOT_WEEKLY_FREE_SQUARE_LIMIT - (row ? row.free_square_wins : 0)),
    limitsEnforced: true,
  };
}
function slotWeeklyRecordSpin(userId, omegaHit, freeSquareWon) {
  db.prepare(
    `INSERT INTO slot_weekly (user_id, week_key, spins, omega_hits, free_square_wins, updated_at)
     VALUES (?, ?, 1, ?, ?, ?)
     ON CONFLICT(user_id, week_key) DO UPDATE SET
       spins = spins + 1,
       omega_hits = omega_hits + excluded.omega_hits,
       free_square_wins = free_square_wins + excluded.free_square_wins,
       updated_at = excluded.updated_at`
  ).run(userId, slotWeekKey(), omegaHit ? 1 : 0, freeSquareWon ? 1 : 0, Date.now());
}
/* Saturday-night spin lock (Jango confirmed Dec 15, 2026): once the
 * board numbers are pulled for the week (Saturday night, NFL), no
 * more slot spins that week — nobody spins for a free square after
 * the numbers are out. Spins reopen Monday with the new week
 * (Monday-start, America/Chicago, same week logic as slot_weekly).
 *
 * Rule: spins lock when any board has numbers_drawn_at in the
 * current week. The house can override for the current week only
 * (House View unlock/relock, e.g. numbers pulled by mistake or on a
 * test board); the override is stored in settings with its week key
 * and stops applying when the week rolls over. Drawing numbers
 * again clears the override, so a fresh draw always locks. */
function slotSpinLock() {
  const weekKey = slotWeekKey();
  let override = null;
  try {
    const raw = getSetting('slot_spin_lock_override');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.weekKey === weekKey) override = parsed;
    }
  } catch (e) { override = null; }
  const drawn = db.prepare(
    'SELECT id, title, numbers_drawn_at FROM boards ' +
    'WHERE numbers_drawn_at IS NOT NULL ORDER BY numbers_drawn_at DESC'
  ).all().find(b => slotWeekKey(new Date(b.numbers_drawn_at)) === weekKey) || null;
  const autoLocked = !!drawn;
  const locked = override ? !!override.locked : autoLocked;
  return {
    locked,
    weekKey,
    autoLocked,
    override: override
      ? { locked: !!override.locked, at: override.at || null }
      : null,
    source: override ? 'house' : (autoLocked ? 'draw' : null),
    boardId: drawn ? drawn.id : null,
    boardTitle: drawn ? drawn.title : null,
    drawnAt: drawn ? drawn.numbers_drawn_at : null,
    message: locked
      ? 'Spins are locked — numbers are pulled for this week. Spins reopen Monday.'
      : '',
  };
}
function setSlotSpinLockOverride(locked) {
  if (locked == null) {
    db.prepare("DELETE FROM settings WHERE key = 'slot_spin_lock_override'").run();
  } else {
    setSetting('slot_spin_lock_override', JSON.stringify({
      weekKey: slotWeekKey(), locked: !!locked, at: Date.now(),
    }));
  }
  return slotSpinLock();
}
function pendingFreeCredit(userId) {
  return db.prepare(
    "SELECT * FROM free_square_credits WHERE user_id = ? AND status = 'pending' ORDER BY id LIMIT 1"
  ).get(userId) || null;
}
function newestOpenBoard() {
  return db.prepare(
    "SELECT * FROM boards WHERE status = 'open' ORDER BY id DESC LIMIT 1"
  ).get() || null;
}
function hasFreeSquareOnOpenBoard(userId) {
  const row = db.prepare(
    `SELECT c.id FROM claims c JOIN boards b ON b.id = c.board_id
     WHERE c.user_id = ? AND c.is_free = 1 AND b.status = 'open' LIMIT 1`
  ).get(userId);
  return !!row;
}
function freeSquareStatus(userId) {
  const credit = pendingFreeCredit(userId);
  const open = newestOpenBoard();
  return {
    pending: !!credit,
    creditId: credit ? credit.id : null,
    banked: !!credit && !open,
    openBoard: open ? { id: open.id, title: open.title } : null,
    hasFreeOnOpenBoard: hasFreeSquareOnOpenBoard(userId),
  };
}
/* Award on Omega-Omega-Omega. One free square per person per board:
 * a pending (unredeemed) credit or a free square already held on a
 * currently open board blocks a second award; credits still pay. */
function awardFreeSquare(userId) {
  const open = newestOpenBoard();
  if (slotWeekly(userId).freeSquareWinsThisWeek >= SLOT_WEEKLY_FREE_SQUARE_LIMIT) {
    return {
      awarded: false, banked: false, weeklyLimit: true,
      message: 'Omega bonus! You already won your free square this week — ' +
        'one per player per week, and the house eats that square. Credits paid, ' +
        'no second free square. It resets Monday.',
    };
  }
  if (pendingFreeCredit(userId)) {
    return {
      awarded: false, banked: !open,
      message: 'Omega bonus! You already have a free square credit waiting — ' +
        'pick your free square on the open board. Credits paid, no second free square.',
    };
  }
  if (hasFreeSquareOnOpenBoard(userId)) {
    return {
      awarded: false, banked: false,
      message: 'Omega bonus! You already have your free square on this board — ' +
        'one per person per board. Credits paid.',
    };
  }
  const info = db.prepare(
    'INSERT INTO free_square_credits (user_id, status, created_at) VALUES (?, ?, ?)'
  ).run(userId, 'pending', Date.now());
  return {
    awarded: true,
    banked: !open,
    creditId: Number(info.lastInsertRowid),
    message: open
      ? 'OMEGA BONUS! You won a FREE square — go to the Squares tab, open a board, and tap Use FREE square, then pick your square.'
      : 'OMEGA BONUS! You won a FREE square. No board is open right now, so it is banked and ready when the next board opens.',
  };
}
const SLOT_START = 1000;
const SLOT_BETS = [5, 10, 25, 50, 100];
const SLOT_SYMBOLS = [
  { key: 'seven',   label: '7',    weight: 1, triple: 500 },
  { key: 'omega',   label: 'Ω',    weight: 1, triple: 250 },
  { key: 'diamond', label: '💎',   weight: 2, triple: 100 },
  { key: 'bar',     label: 'BAR',  weight: 2, triple: 50 },
  { key: 'bell',    label: '🔔',   weight: 3, triple: 25 },
  { key: 'clover',  label: '🍀',   weight: 3, triple: 15 },
  { key: 'lemon',   label: '🍋',   weight: 4, triple: 10 },
  { key: 'cherry',  label: '🍒',   weight: 4, triple: 8 },
];
const SLOT_STRIP = [];
for (const sym of SLOT_SYMBOLS) for (let i = 0; i < sym.weight; i++) SLOT_STRIP.push(sym.key);
function slotAccount(userId) {
  let row = db.prepare('SELECT * FROM slot_accounts WHERE user_id = ?').get(userId);
  if (!row) {
    db.prepare('INSERT INTO slot_accounts (user_id, balance, updated_at) VALUES (?, ?, ?)')
      .run(userId, SLOT_START, Date.now());
    row = db.prepare('SELECT * FROM slot_accounts WHERE user_id = ?').get(userId);
  }
  return row;
}
function slotState(row, userId) {
  return {
    playMoney: true,
    balance: row.balance,
    bets: SLOT_BETS,
    minBet: SLOT_BETS[0],
    canRefill: row.balance < SLOT_BETS[0],
    refillAmount: SLOT_START,
    stats: {
      totalSpins: row.total_spins,
      totalWon: row.total_won,
      biggestWin: row.biggest_win,
      refills: row.refills,
    },
    paytable: SLOT_SYMBOLS.map(sym => ({ key: sym.key, label: sym.label, triple: sym.triple })),
    pairPayouts: [
      { label: 'Any two 7s', multiplier: 10 },
      { label: 'Any two cherries', multiplier: 3 },
    ],
    freeSquare: userId ? freeSquareStatus(userId) : null,
    weekly: userId ? slotWeekly(userId) : null,
    spinLock: slotSpinLock(),
  };
}
function slotPayout(reels) {
  const [a, b, c] = reels;
  if (a === b && b === c) {
    const sym = SLOT_SYMBOLS.find(x => x.key === a);
    return { multiplier: sym.triple, label: 'Three ' + sym.label + ' — JACKPOT LINE!' };
  }
  const sevens = reels.filter(r => r === 'seven').length;
  if (sevens === 2) return { multiplier: 10, label: 'Two 7s!' };
  const cherries = reels.filter(r => r === 'cherry').length;
  if (cherries === 2) return { multiplier: 3, label: 'Two cherries!' };
  return { multiplier: 0, label: '' };
}
function handleSlots(req, res, parts, body, user) {
  if (parts[1] !== 'slots') return false;
  if (!user) { sendJson(res, 401, { error: 'Sign in to play slots.' }); return true; }
  const row = slotAccount(user.id);
  if (parts.length === 2 && req.method === 'GET') {
    sendJson(res, 200, slotState(row, user.id));
    return true;
  }
  if (parts[2] === 'spin' && req.method === 'POST') {
    const bet = parseInt(body.bet, 10);
    if (!SLOT_BETS.includes(bet)) {
      sendJson(res, 400, { error: 'Pick a bet: ' + SLOT_BETS.join(', ') + ' credits.' });
      return true;
    }
    const weeklyBefore = slotWeekly(user.id);
    const spinLock = slotSpinLock();
    if (spinLock.locked) {
      sendJson(res, 409, {
        error: spinLock.message,
        balance: row.balance, weekly: weeklyBefore, spinLock,
      });
      return true;
    }
    if (weeklyBefore.spinsThisWeek >= SLOT_WEEKLY_SPIN_LIMIT) {
      sendJson(res, 409, {
        error: 'That is all 6 spins for this week (' + weeklyBefore.spinsThisWeek +
          ' of ' + SLOT_WEEKLY_SPIN_LIMIT + ' used, 0 left). Spins reset Monday.',
        balance: row.balance, weekly: weeklyBefore,
      });
      return true;
    }
    if (row.balance < bet) {
      sendJson(res, 409, { error: 'Not enough play credits for that bet.', balance: row.balance, canRefill: row.balance < SLOT_BETS[0], weekly: weeklyBefore });
      return true;
    }
    const reels = [0, 1, 2].map(() => SLOT_STRIP[crypto.randomInt(0, SLOT_STRIP.length)]);
    const pay = slotPayout(reels);
    const win = bet * pay.multiplier;
    const balance = row.balance - bet + win;
    db.prepare(`UPDATE slot_accounts SET balance = ?, total_spins = total_spins + 1,
                total_won = total_won + ?, biggest_win = MAX(biggest_win, ?), updated_at = ?
                WHERE user_id = ?`)
      .run(balance, win, win, Date.now(), user.id);
    const labels = reels.map(k => SLOT_SYMBOLS.find(x => x.key === k).label);
    const omegaBonus = reels.every(k => k === 'omega');
    const freeSquare = omegaBonus ? awardFreeSquare(user.id) : null;
    slotWeeklyRecordSpin(user.id, omegaBonus, !!(freeSquare && freeSquare.awarded));
    if (freeSquare && freeSquare.awarded) {
      broadcast({ type: 'free-square', name: user.display_name, banked: freeSquare.banked });
    }
    if (omegaBonus) {
      const openBoard = newestOpenBoard();
      const detail = freeSquare && freeSquare.awarded
        ? (freeSquare.banked
          ? 'Hit Omega-Omega-Omega — free square banked (no board open)'
          : 'Hit Omega-Omega-Omega — won a free square' +
            (openBoard ? ' on ' + openBoard.title : ''))
        : 'Hit Omega-Omega-Omega — credits only (free square already won this week or waiting)';
      recordHouseNotification('omega_hit', user.id, user.display_name, detail);
    }
    sendJson(res, 200, {
      ok: true, playMoney: true, bet, reels, labels,
      multiplier: pay.multiplier, win, label: pay.label, balance,
      canRefill: balance < SLOT_BETS[0],
      omegaBonus,
      freeSquare,
      freeSquareStatus: freeSquareStatus(user.id),
      weekly: slotWeekly(user.id),
      spinLock: slotSpinLock(),
    });
    return true;
  }
  if (parts[2] === 'refill' && req.method === 'POST') {
    if (row.balance >= SLOT_BETS[0]) {
      sendJson(res, 409, { error: 'Free refill unlocks when you are broke (under ' + SLOT_BETS[0] + ' credits).', balance: row.balance });
      return true;
    }
    db.prepare('UPDATE slot_accounts SET balance = ?, refills = refills + 1, updated_at = ? WHERE user_id = ?')
      .run(SLOT_START, Date.now(), user.id);
    sendJson(res, 200, { ok: true, playMoney: true, balance: SLOT_START });
    return true;
  }
  sendJson(res, 404, { error: 'Not found.' });
  return true;
}

/* Seed two starter boards on first run so the home screen is not empty. */
(function seed() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM boards').get().n;
  if (n > 0) return;
  const now = Date.now();
  db.prepare(`INSERT INTO boards (type, title, sport, team_top, team_side, price, house_square, created_at)
              VALUES ('main', 'Main Board — $25 Squares', 'football', '', '', ?, ?, ?)`)
    .run(MAIN_PRICE, crypto.randomInt(0, 100), now);
  db.prepare(`INSERT INTO boards (type, title, sport, team_top, team_side, price, house_square, created_at)
              VALUES ('shotgun', 'Shotgun Board — $50 Squares', 'football', '', '', ?, ?, ?)`)
    .run(SHOTGUN_PRICE, crypto.randomInt(0, 10), now);
})();

/* ---------------- API ---------------- */
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;
  const user = currentUser(req);
  const admin = isAdmin(req);
  const ip = req.socket.remoteAddress || 'unknown';
  let body = {};
  if (method === 'POST' || method === 'DELETE') {
    try { body = await readBody(req); }
    catch (e) { return sendJson(res, 400, { error: 'Bad request body.' }); }
  }

  /* ---- Auth ---- */
  if (parts[1] === 'signup' && method === 'POST') {
    if (rateLimited(ip)) return sendJson(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    const email = cleanText(body.email, 120).toLowerCase();
    const password = String(body.password || '');
    const displayName = cleanText(body.displayName, 40);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email address.' });
    if (password.length < 8) return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
    if (!displayName) return sendJson(res, 400, { error: 'Enter the name to show on your squares.' });
    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (exists) return sendJson(res, 409, { error: 'That email already has an account. Sign in instead.' });
    const info = db.prepare(
      'INSERT INTO users (email, display_name, pass_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(email, displayName, hashPassword(password), Date.now());
    createSession(res, Number(info.lastInsertRowid), false);
    recordHouseNotification('signup', Number(info.lastInsertRowid), displayName,
      'New player signed up');
    return sendJson(res, 201, { ok: true, user: { email, displayName } });
  }

  if (parts[1] === 'login' && method === 'POST') {
    if (rateLimited(ip)) return sendJson(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    const email = cleanText(body.email, 120).toLowerCase();
    const password = String(body.password || '');
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (row && row.locked_until > Date.now()) {
      const mins = Math.ceil((row.locked_until - Date.now()) / 60000);
      return sendJson(res, 423, { error: 'Account locked after bad tries. Try again in ' + mins + ' minute(s).' });
    }
    if (!row || !verifyPassword(password, row.pass_hash)) {
      if (row) {
        const fails = row.failed_logins + 1;
        const lock = fails >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
        db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?')
          .run(lock ? 0 : fails, lock, row.id);
      }
      return sendJson(res, 401, { error: 'Email or password is wrong.' });
    }
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = 0 WHERE id = ?').run(row.id);
    createSession(res, row.id, false);
    return sendJson(res, 200, { ok: true, user: { email: row.email, displayName: row.display_name } });
  }

  if (parts[1] === 'logout' && method === 'POST') {
    destroySession(req, res, 'cc_session');
    return sendJson(res, 200, { ok: true });
  }

  if (parts[1] === 'me' && method === 'GET') {
    return sendJson(res, 200, {
      user: user ? { email: user.email, displayName: user.display_name } : null,
      admin,
      adminConfigured: adminConfigured(),
      associateConfigured: associateConfigured(),
    });
  }

  /* ---- My picks / balance ---- */
  if (parts[1] === 'my' && method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
    const rows = db.prepare(
      `SELECT c.id AS claim_id, c.square, c.paid, c.pay_method, c.is_free,
              b.id AS board_id, b.title, b.type, b.price, b.sport
       FROM claims c JOIN boards b ON b.id = c.board_id
       WHERE c.user_id = ? ORDER BY b.id, c.square`).all(user.id);
    const owed = rows.filter(r => !r.paid && !r.is_free).reduce((s, r) => s + r.price, 0);
    const paidTotal = rows.filter(r => r.paid && !r.is_free).reduce((s, r) => s + r.price, 0);
    const payment = paymentInfoFor(user);
    return sendJson(res, 200, {
      picks: rows, owed, paidTotal,
      totalOwed: payment.owed, payment,
      freeSquare: freeSquareStatus(user.id),
    });
  }

  /* ---- How to pay (signed-in customers only) ---- */
  if (parts[1] === 'payment-info' && method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
    return sendJson(res, 200, paymentInfoFor(user));
  }

  /* ---- Boards (community view) ---- */
  if (parts[1] === 'boards' && parts.length === 2 && method === 'GET') {
    if (!user && !admin) return sendJson(res, 401, { error: 'Sign in to see the boards.' });
    const boards = db.prepare('SELECT * FROM boards ORDER BY id DESC').all();
    return sendJson(res, 200, { boards: boards.map(b => boardDetail(b, { user, admin })) });
  }

  if (parts[1] === 'boards' && parts.length >= 3) {
    const boardId = parseInt(parts[2], 10);
    const board = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
    if (!board) return sendJson(res, 404, { error: 'Board not found.' });

    if (parts.length === 3 && method === 'GET') {
      if (!user && !admin) return sendJson(res, 401, { error: 'Sign in to see the board.' });
      return sendJson(res, 200, { board: boardDetail(board, { user, admin }) });
    }

    if (parts[3] === 'claim' && method === 'POST') {
      if (!user) return sendJson(res, 401, { error: 'Sign up or sign in to pick a square.' });
      if (board.status !== 'open') return sendJson(res, 409, { error: 'This board is closed.' });
      const square = parseInt(body.square, 10);
      if (!Number.isInteger(square) || square < 0 || square >= squareCount(board)) {
        return sendJson(res, 400, { error: 'Pick a valid square.' });
      }
      if (square === board.house_square) return sendJson(res, 409, { error: 'That is the house square.' });
      const taken = db.prepare('SELECT id FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
      if (taken) return sendJson(res, 409, { error: 'That square is already purchased.' });
      if (body.free) {
        const credit = pendingFreeCredit(user.id);
        if (!credit) {
          return sendJson(res, 409, { error: 'No free square credit waiting. Hit three Omegas on Slots to win one.' });
        }
        const already = db.prepare(
          'SELECT id FROM claims WHERE board_id = ? AND user_id = ? AND is_free = 1'
        ).get(boardId, user.id);
        if (already) {
          return sendJson(res, 409, { error: 'You already have your free square on this board — one per person per board.' });
        }
        const info = db.prepare(
          'INSERT INTO claims (board_id, square, user_id, paid, pay_method, is_free, created_at) VALUES (?, ?, ?, 1, ?, 1, ?)'
        ).run(boardId, square, user.id, 'FREE — Omega bonus', Date.now());
        db.prepare(
          "UPDATE free_square_credits SET status = 'redeemed', board_id = ?, claim_id = ?, redeemed_at = ? WHERE id = ?"
        ).run(boardId, Number(info.lastInsertRowid), Date.now(), credit.id);
        broadcast({ type: 'claim', boardId, square, name: user.display_name, free: true });
        return sendJson(res, 201, {
          ok: true, free: true,
          board: boardDetail(board, { user, admin }),
          payment: paymentInfoFor(user),
          freeSquare: freeSquareStatus(user.id),
        });
      }
      db.prepare('INSERT INTO claims (board_id, square, user_id, created_at) VALUES (?, ?, ?, ?)')
        .run(boardId, square, user.id, Date.now());
      broadcast({ type: 'claim', boardId, square, name: user.display_name });
      return sendJson(res, 201, {
        ok: true, board: boardDetail(board, { user, admin }),
        payment: paymentInfoFor(user),
      });
    }

    if (parts[3] === 'unclaim' && method === 'POST') {
      if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
      const square = parseInt(body.square, 10);
      const claim = db.prepare('SELECT * FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
      if (!claim) return sendJson(res, 404, { error: 'That square is not claimed.' });
      if (claim.user_id !== user.id) return sendJson(res, 403, { error: 'You can only remove your own picks.' });
      if (claim.paid && !claim.is_free) return sendJson(res, 409, { error: 'That square is already paid — ask the house to release it.' });
      if (claim.is_free) {
        db.prepare(
          "UPDATE free_square_credits SET status = 'pending', board_id = NULL, claim_id = NULL, redeemed_at = NULL WHERE claim_id = ? AND status = 'redeemed'"
        ).run(claim.id);
      }
      db.prepare('DELETE FROM claims WHERE id = ?').run(claim.id);
      broadcast({ type: 'unclaim', boardId, square });
      return sendJson(res, 200, { ok: true, board: boardDetail(board, { user, admin }) });
    }
  }

  /* ---- Game schedule picker (NFL / NBA / MLB) ---- */
  if (parts[1] === 'schedule' && method === 'GET') {
    if (!user && !admin) return sendJson(res, 401, { error: 'Sign in first.' });
    const sport = String(url.searchParams.get('sport') || '').toLowerCase();
    if (!['nfl', 'nba', 'mlb', 'ncaaf', 'ncaam', 'ncaabaseball'].includes(sport)) {
      return sendJson(res, 400, { error: 'Pick a sport first.' });
    }
    try {
      const { games, cached } = await getSchedule(sport);
      return sendJson(res, 200, { sport, games, cached, fetchedAt: new Date().toISOString() });
    } catch (e) {
      const stale = scheduleCache.get(sport);
      return sendJson(res, 200, {
        sport,
        games: stale ? stale.games : [],
        cached: !!stale,
        error: 'Schedule could not be loaded right now. You can still create the board manually.',
      });
    }
  }

  /* ---- Live updates stream ---- */
  if (parts[1] === 'events' && method === 'GET') {
    if (!user && !admin) return sendJson(res, 401, { error: 'Sign in first.' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('data: ' + JSON.stringify({ type: 'connected' }) + '\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  /* ---- Slots (play money only) ---- */
  if (handleSlots(req, res, parts, body, user)) return;

  /* ---- Contests: pick'em / parlay / fantasy ---- */
  if (await handleContests(req, res, url, parts, body, user, admin)) return;

  /* ---- Admin / house ---- */
  if (parts[1] === 'admin') {
    if (parts[2] === 'setup' && method === 'POST') {
      if (adminConfigured()) return sendJson(res, 409, { error: 'House passcode is already set.' });
      const passcode = String(body.passcode || '');
      if (passcode.length < 6) return sendJson(res, 400, { error: 'Passcode must be at least 6 characters.' });
      db.prepare("INSERT INTO settings (key, value) VALUES ('admin_hash', ?)").run(hashPassword(passcode));
      createSession(res, null, true);
      return sendJson(res, 201, { ok: true });
    }
    if (parts[2] === 'login' && method === 'POST') {
      if (rateLimited(ip)) return sendJson(res, 429, { error: 'Too many tries. Wait a few minutes.' });
      if (!adminConfigured()) return sendJson(res, 409, { error: 'House passcode is not set yet. Set it up first.' });
      if (!checkAdminPasscode(body.passcode || '')) return sendJson(res, 401, { error: 'Wrong house passcode.' });
      createSession(res, null, true);
      return sendJson(res, 200, { ok: true });
    }
    if (parts[2] === 'logout' && method === 'POST') {
      destroySession(req, res, 'cc_admin');
      return sendJson(res, 200, { ok: true });
    }

    if (!admin) return sendJson(res, 401, { error: 'House sign-in required.' });

    if (parts[2] === 'associate-passcode' && method === 'POST') {
      const passcode = String(body.passcode || '');
      if (!passcode) {
        db.prepare("DELETE FROM settings WHERE key = 'associate_hash'").run();
        return sendJson(res, 200, { ok: true, associateConfigured: false });
      }
      if (passcode.length < 6) return sendJson(res, 400, { error: 'Associate code must be at least 6 characters.' });
      db.prepare("INSERT INTO settings (key, value) VALUES ('associate_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(hashPassword(passcode));
      return sendJson(res, 200, { ok: true, associateConfigured: true });
    }

    if (parts[2] === 'payment-settings' && method === 'POST') {
      const slots = [1, 2].map(n => ({
        method: cleanText(body['method' + n], 30),
        destination: cleanText(body['destination' + n], 120),
      }));
      for (const s of slots) {
        if (s.destination && !s.method) {
          return sendJson(res, 400, { error: 'Give each payment destination a method name (e.g. Zelle, Cash App).' });
        }
        if (s.method && !s.destination) {
          return sendJson(res, 400, { error: 'Give ' + s.method + ' a destination, or clear the method.' });
        }
        if (/^cash$/i.test(s.method)) {
          return sendJson(res, 400, { error: 'Cash is not accepted. Use an electronic method.' });
        }
      }
      slots.forEach((s, i) => {
        setSetting('pay_method_' + (i + 1), s.method);
        setSetting('pay_dest_' + (i + 1), s.destination);
      });
      broadcast({ type: 'payment-settings' });
      return sendJson(res, 200, { ok: true, methods: paymentMethods() });
    }

    if (parts[2] === 'boards' && parts.length === 3 && method === 'POST') {
      const type = body.type === 'shotgun' ? 'shotgun' : 'main';
      const sport = SPORTS[body.sport] ? body.sport : 'football';
      let price = parseInt(body.price, 10);
      if (!Number.isInteger(price)) price = type === 'main' ? MAIN_PRICE : SHOTGUN_PRICE;
      if (price < 5) return sendJson(res, 400, { error: 'Lowest square is $5.' });
      if (price > 1000) return sendJson(res, 400, { error: 'Square price is too high.' });
      const title = cleanText(body.title, 80) ||
        (type === 'main' ? 'Main Board — $' + price + ' Squares' : 'Shotgun Board — $' + price + ' Squares');
      const teamTop = cleanText(body.teamTop, 40);
      const teamSide = cleanText(body.teamSide, 40);
      let gameTime = null;
      if (body.gameTime) {
        const t = new Date(body.gameTime);
        if (!isNaN(t.getTime())) gameTime = t.toISOString();
      }
      const gameLabel = cleanText(body.gameLabel, 60) || null;
      const total = type === 'main' ? 100 : 10;
      const houseSquare = crypto.randomInt(0, total);
      const info = db.prepare(
        `INSERT INTO boards (type, title, sport, team_top, team_side, price, house_square, game_time, game_label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(type, title, sport, teamTop, teamSide,
             price, houseSquare, gameTime, gameLabel, Date.now());
      const board = db.prepare('SELECT * FROM boards WHERE id = ?').get(Number(info.lastInsertRowid));
      broadcast({ type: 'board', boardId: board.id });
      return sendJson(res, 201, { ok: true, board: boardDetail(board, { user, admin }) });
    }

    if (parts[2] === 'boards' && parts.length >= 4) {
      const boardId = parseInt(parts[3], 10);
      const board = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
      if (!board) return sendJson(res, 404, { error: 'Board not found.' });
      const action = parts[4];

      if (action === 'close' && method === 'POST') {
        db.prepare("UPDATE boards SET status = 'closed' WHERE id = ?").run(boardId);
        broadcast({ type: 'board', boardId });
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'reopen' && method === 'POST') {
        db.prepare("UPDATE boards SET status = 'open' WHERE id = ?").run(boardId);
        broadcast({ type: 'board', boardId });
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'delete' && method === 'POST') {
        db.prepare(
          "UPDATE free_square_credits SET status = 'pending', board_id = NULL, claim_id = NULL, redeemed_at = NULL WHERE board_id = ? AND status = 'redeemed'"
        ).run(boardId);
        db.prepare(
          'UPDATE free_square_credits SET board_id = NULL, claim_id = NULL WHERE board_id = ?'
        ).run(boardId);
        db.prepare('DELETE FROM claims WHERE board_id = ?').run(boardId);
        db.prepare('DELETE FROM scores WHERE board_id = ?').run(boardId);
        db.prepare('DELETE FROM boards WHERE id = ?').run(boardId);
        broadcast({ type: 'board', boardId });
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'house' && method === 'POST') {
        const square = parseInt(body.square, 10);
        if (!Number.isInteger(square) || square < 0 || square >= squareCount(board)) {
          return sendJson(res, 400, { error: 'Pick a valid square.' });
        }
        const taken = db.prepare('SELECT id FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
        if (taken) return sendJson(res, 409, { error: 'That square is already purchased by a customer.' });
        db.prepare('UPDATE boards SET house_square = ? WHERE id = ?').run(square, boardId);
        broadcast({ type: 'board', boardId });
        const fresh = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
        return sendJson(res, 200, { ok: true, board: boardDetail(fresh, { user, admin }) });
      }
      if (action === 'draw' && method === 'POST') {
        const sold = db.prepare('SELECT COUNT(*) AS n FROM claims WHERE board_id = ?').get(boardId).n;
        const sellable = squareCount(board) - 1;
        if (sold < sellable && !body.force) {
          return sendJson(res, 409, {
            error: 'Board is not full yet (' + sold + ' of ' + sellable + ' sold). Confirm to draw anyway.',
            needsConfirm: true, sold, sellable,
          });
        }
        if (board.type === 'main') {
          db.prepare('UPDATE boards SET numbers_top = ?, numbers_side = ?, numbers_drawn_at = ? WHERE id = ?')
            .run(JSON.stringify(shuffleDigits()), JSON.stringify(shuffleDigits()), Date.now(), boardId);
        } else {
          db.prepare('UPDATE boards SET numbers = ?, numbers_drawn_at = ? WHERE id = ?')
            .run(JSON.stringify(shuffleDigits()), Date.now(), boardId);
        }
        /* Numbers pulled = slot spins lock for the rest of the week.
         * A fresh draw clears any house unlock override. */
        setSlotSpinLockOverride(null);
        broadcast({ type: 'draw', boardId });
        broadcast({ type: 'spin-lock', spinLock: slotSpinLock() });
        const fresh = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
        return sendJson(res, 200, { ok: true, board: boardDetail(fresh, { user, admin }) });
      }
      if (action === 'score' && method === 'POST') {
        const period = parseInt(body.period, 10);
        const scoreTop = parseInt(body.scoreTop, 10);
        const scoreSide = parseInt(body.scoreSide, 10);
        if (!Number.isInteger(period) || period < 0 || period > 3 ||
            !Number.isInteger(scoreTop) || !Number.isInteger(scoreSide) ||
            scoreTop < 0 || scoreSide < 0 || scoreTop > 999 || scoreSide > 999) {
          return sendJson(res, 400, { error: 'Enter a valid period and scores.' });
        }
        db.prepare(
          `INSERT INTO scores (board_id, period, score_top, score_side, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(board_id, period) DO UPDATE SET score_top = excluded.score_top,
             score_side = excluded.score_side, created_at = excluded.created_at`)
          .run(boardId, period, scoreTop, scoreSide, Date.now());
        const fresh = db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId);
        const detail = boardDetail(fresh, { user, admin });
        const winner = detail.winners.find(w => w.period === period);
        broadcast({ type: 'score', boardId, period, winner });
        return sendJson(res, 200, { ok: true, board: detail, winner });
      }
      if (action === 'cancel-claim' && method === 'POST') {
        const square = parseInt(body.square, 10);
        const claim = db.prepare('SELECT * FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
        if (!claim) return sendJson(res, 404, { error: 'That square is not claimed.' });
        if (claim.is_free) {
          // House releasing a free square cancels the bonus credit too.
          db.prepare(
            "UPDATE free_square_credits SET status = 'cancelled', claim_id = NULL, cancelled_at = ? WHERE claim_id = ?"
          ).run(Date.now(), claim.id);
        }
        db.prepare('DELETE FROM claims WHERE id = ?').run(claim.id);
        broadcast({ type: 'unclaim', boardId, square });
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'payment' && method === 'POST') {
        const square = parseInt(body.square, 10);
        const claim = db.prepare('SELECT * FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
        if (!claim) return sendJson(res, 404, { error: 'That square is not claimed.' });
        if (claim.is_free) {
          return sendJson(res, 409, { error: 'That is a FREE Omega bonus square — no payment to mark. Release it to cancel the bonus.' });
        }
        const paid = body.paid ? 1 : 0;
        const methodNote = cleanText(body.method, 30);
        if (paid && /^cash$/i.test(methodNote)) {
          return sendJson(res, 400, { error: 'Cash is not accepted. Use Cash App, Zelle, or another electronic method.' });
        }
        db.prepare('UPDATE claims SET paid = ?, pay_method = ? WHERE id = ?')
          .run(paid, paid ? methodNote : '', claim.id);
        broadcast({ type: 'payment', boardId, square });
        return sendJson(res, 200, { ok: true });
      }
    }

    if (parts[2] === 'slots' && parts[3] === 'spin-lock' && method === 'POST') {
      /* House override for the Saturday-night spin lock, current
       * week only: { locked: true|false } forces the state,
       * { locked: null } (or auto: true) returns to automatic
       * (locked iff numbers were pulled this week). */
      const locked = (body.auto || body.locked == null) ? null : !!body.locked;
      const spinLock = setSlotSpinLockOverride(locked);
      broadcast({ type: 'spin-lock', spinLock });
      return sendJson(res, 200, { ok: true, spinLock });
    }

    if (parts[2] === 'free-squares' && parts[3] === 'cancel' && method === 'POST') {
      const creditId = parseInt(body.creditId, 10);
      const credit = db.prepare('SELECT * FROM free_square_credits WHERE id = ?').get(creditId);
      if (!credit) return sendJson(res, 404, { error: 'Free square credit not found.' });
      if (credit.status === 'cancelled') return sendJson(res, 409, { error: 'That free square is already cancelled.' });
      const claimId = credit.claim_id;
      db.prepare(
        "UPDATE free_square_credits SET status = 'cancelled', claim_id = NULL, cancelled_at = ? WHERE id = ?"
      ).run(Date.now(), creditId);
      if (credit.status === 'redeemed' && claimId) {
        db.prepare('DELETE FROM claims WHERE id = ?').run(claimId);
        if (credit.board_id) broadcast({ type: 'unclaim', boardId: credit.board_id });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (parts[2] === 'notifications' && parts[3] === 'seen' && method === 'POST') {
      db.prepare('UPDATE house_notifications SET seen_at = ? WHERE seen_at IS NULL')
        .run(Date.now());
      return sendJson(res, 200, { ok: true, notifications: houseNotifications(50) });
    }

    if (parts[2] === 'collector' && method === 'GET') {
      const rows = db.prepare(
        `SELECT u.id AS user_id, u.email, u.display_name,
                c.board_id, b.title AS board_title, b.price,
                c.square, c.paid, c.pay_method, c.is_free
         FROM claims c JOIN users u ON u.id = c.user_id JOIN boards b ON b.id = c.board_id
         ORDER BY u.display_name, c.board_id, c.square`).all();
      const customers = {};
      let collected = 0, outstanding = 0;
      for (const r of rows) {
        if (!customers[r.user_id]) {
          customers[r.user_id] = {
            userId: r.user_id, email: r.email, displayName: r.display_name,
            squares: 0, owed: 0, paidTotal: 0, claims: [],
          };
        }
        const c = customers[r.user_id];
        c.squares += 1;
        if (r.is_free) { /* FREE Omega bonus: no owed, no collected */ }
        else if (r.paid) { c.paidTotal += r.price; collected += r.price; }
        else { c.owed += r.price; outstanding += r.price; }
        c.claims.push({
          boardId: r.board_id, boardTitle: r.board_title, square: r.square,
          price: r.is_free ? 0 : r.price, paid: !!r.paid, payMethod: r.pay_method,
          free: !!r.is_free,
        });
      }
      const boards = db.prepare('SELECT * FROM boards ORDER BY id DESC').all().map(b => {
        const agg = db.prepare(
          `SELECT COALESCE(SUM(CASE WHEN is_free = 0 THEN 1 ELSE 0 END), 0) AS sold,
                  COALESCE(SUM(CASE WHEN is_free = 1 THEN 1 ELSE 0 END), 0) AS free_count,
                  COALESCE(SUM(CASE WHEN paid = 1 AND is_free = 0 THEN 1 ELSE 0 END), 0) AS paid_count
           FROM claims WHERE board_id = ?`).get(b.id);
        return {
          id: b.id, title: b.title, type: b.type, price: b.price, status: b.status,
          sold: agg.sold, freeSquares: agg.free_count, sellable: squareCount(b) - 1,
          collected: agg.paid_count * b.price,
          outstanding: (agg.sold - agg.paid_count) * b.price,
        };
      });
      const signedUp = db.prepare(
        `SELECT u.id, u.email, u.display_name, u.created_at,
                COUNT(c.id) AS squares
         FROM users u LEFT JOIN claims c ON c.user_id = u.id
         GROUP BY u.id ORDER BY u.created_at DESC`).all().map(u => ({
          userId: u.id, email: u.email, displayName: u.display_name,
          createdAt: u.created_at, squares: u.squares,
        }));
      const contestRows = db.prepare(
        `SELECT c.id, c.kind, c.title, c.entry_fee,
                COUNT(e.id) AS entries,
                COALESCE(SUM(CASE WHEN e.paid = 1 THEN 1 ELSE 0 END), 0) AS paid_count
         FROM contests c LEFT JOIN contest_entries e ON e.contest_id = c.id
         GROUP BY c.id ORDER BY c.id DESC`).all().map(c => ({
          id: c.id, kind: c.kind, title: c.title, entryFee: c.entry_fee,
          entries: c.entries, pot: c.entries * c.entry_fee,
          collected: c.paid_count * c.entry_fee,
          outstanding: (c.entries - c.paid_count) * c.entry_fee,
        }));
      const fantasyRows = db.prepare(
        `SELECT l.id, l.name, l.entry_fee, l.status,
                COUNT(t.id) AS teams,
                COALESCE(SUM(CASE WHEN t.paid = 1 THEN 1 ELSE 0 END), 0) AS paid_count
         FROM fantasy_leagues l LEFT JOIN fantasy_teams t ON t.league_id = l.id
         GROUP BY l.id ORDER BY l.id DESC`).all().map(l => ({
          id: l.id, name: l.name, entryFee: l.entry_fee, status: l.status,
          teams: l.teams, pot: l.teams * l.entry_fee,
          collected: l.paid_count * l.entry_fee,
          outstanding: (l.teams - l.paid_count) * l.entry_fee,
        }));
      const freeSquares = db.prepare(
        `SELECT f.id, f.status, f.created_at, f.redeemed_at, f.cancelled_at,
                u.display_name, u.email,
                b.title AS board_title, c.square
         FROM free_square_credits f
         JOIN users u ON u.id = f.user_id
         LEFT JOIN boards b ON b.id = f.board_id
         LEFT JOIN claims c ON c.id = f.claim_id
         ORDER BY f.id DESC LIMIT 100`).all().map(f => ({
          id: f.id, status: f.status,
          displayName: f.display_name, email: f.email,
          boardTitle: f.board_title || null,
          square: f.square == null ? null : f.square,
          createdAt: f.created_at, redeemedAt: f.redeemed_at,
          banked: f.status === 'pending' && !newestOpenBoard(),
        }));
      return sendJson(res, 200, {
        customers: Object.values(customers), boards, collected, outstanding, signedUp,
        freeSquares,
        notifications: houseNotifications(50),
        emailAlerts: emailAlertStatus(),
        spinLock: slotSpinLock(),
        contests: contestRows, fantasy: fantasyRows,
        paymentMethods: paymentMethods(),
        paymentSettings: [1, 2].map(n => ({
          method: getSetting('pay_method_' + n),
          destination: getSetting('pay_dest_' + n),
        })),
      });
    }
  }

  return sendJson(res, 404, { error: 'Not found.' });
}

/* ---------------- Frontend (single page, inline) ---------------- */
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cream City — Sports Squares</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         background: #0b3d24; color: #fff; min-height: 100vh; }
  .hero { position: relative; overflow: hidden; text-align: center;
          padding: 34px 16px 22px;
          background: #0b3d24; }
  .hero h1 { font-size: clamp(40px, 11vw, 76px); letter-spacing: 2px; line-height: 1;
             color: #ffd94d; text-shadow: 0 3px 0 #8a6d00, 0 6px 18px rgba(0,0,0,.55);
             font-weight: 900; }
  .hero .tag { margin-top: 8px; font-size: clamp(14px, 4vw, 19px); color: #eafff1; }
  .hero .man { font-size: clamp(52px, 15vw, 92px); line-height: 1.15; }
  .hero .logo { width: min(80vw, 340px); height: auto; display: block; margin: 0 auto; }
  .chips { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; margin-top: 14px; }
  .chip { background: rgba(0,0,0,.35); border: 1px solid #ffd94d; color: #ffe98a;
          border-radius: 999px; padding: 7px 14px; font-weight: 700; font-size: 14px; }
  .bill { position: absolute; top: -40px; color: #7ee2a0; font-weight: 900;
          animation: fall linear infinite; opacity: .85; pointer-events: none; }
  @keyframes fall { to { transform: translateY(340px) rotate(320deg); } }
  .wrap { max-width: 860px; margin: 0 auto; padding: 16px 12px 60px; }
  .card { background: #ffffff; color: #14261b; border-radius: 14px; padding: 16px;
          margin: 14px 0; box-shadow: 0 6px 20px rgba(0,0,0,.35); }
  .card h2 { font-size: 20px; margin-bottom: 8px; }
  .card h3 { font-size: 16px; margin: 14px 0 6px; }
  .muted { color: #5a6b60; font-size: 14px; }
  label { display: block; font-size: 14px; font-weight: 600; margin: 10px 0 4px; }
  input, select { width: 100%; padding: 12px; font-size: 16px; border: 1.5px solid #b9c9be;
                  border-radius: 9px; background: #fbfefc; color: #14261b; }
  button { cursor: pointer; border: 0; border-radius: 10px; font-weight: 800;
           padding: 13px 18px; font-size: 16px; }
  .btn-gold { background: #ffd94d; color: #3d2f00; width: 100%; margin-top: 14px; }
  .btn-green { background: #14703c; color: #fff; }
  .btn-ghost { background: #e6efe8; color: #14532d; }
  .btn-red { background: #c81010; color: #fff; }
  .btn-sm { padding: 8px 12px; font-size: 14px; border-radius: 8px; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .row > * { flex: 1; }
  .err { background: #fde8e8; color: #8a0f0f; border-radius: 9px; padding: 10px 12px;
         margin-top: 12px; font-size: 14px; display: none; }
  .ok { background: #e2f6e8; color: #0e5c2e; border-radius: 9px; padding: 10px 12px;
        margin-top: 12px; font-size: 14px; display: none; }
  .topbar { display: flex; justify-content: space-between; align-items: center;
            gap: 10px; flex-wrap: wrap; }
  .boardlink { display: block; width: 100%; text-align: left; background: #f4faf5;
               border: 1.5px solid #cfe3d4; border-radius: 12px; padding: 14px;
               margin: 10px 0; color: #14261b; }
  .boardlink .t { font-size: 18px; font-weight: 800; }
  .gridwrap { overflow-x: auto; padding-bottom: 6px; }
  table.board { border-collapse: collapse; margin: 0 auto; }
  table.board td, table.board th { border: 1.5px solid #9db8a6; text-align: center;
    vertical-align: middle; padding: 2px; }
  table.board th { background: #0b3d24; color: #ffd94d; font-size: 16px;
                   width: 52px; height: 34px; }
  td.sq { width: 52px; height: 52px; font-size: 11px; font-weight: 700; cursor: pointer;
          background: #ffffff; color: #14532d; word-break: break-word; line-height: 1.15; }
  td.sq.open:hover { background: #fff7cf; }
  td.sq.taken { background: #dcefe2; color: #0b3d24; cursor: default; }
  td.sq.mine { background: #ffd94d; color: #3d2f00; cursor: pointer; }
  td.sq.house { background: #14261b; color: #ffd94d; cursor: default; }
  td.sq.winner { outline: 3.5px solid #c81010; outline-offset: -3.5px;
                 background: #ffe1e1 !important; }
  .shotgun { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; }
  .sg { width: 72px; text-align: center; }
  .sg .num { background: #0b3d24; color: #ffd94d; font-weight: 900; font-size: 18px;
             border-radius: 8px 8px 0 0; padding: 5px 0; min-height: 32px; }
  .sg .cell { border: 1.5px solid #9db8a6; border-top: 0; border-radius: 0 0 8px 8px;
              min-height: 58px; display: flex; align-items: center; justify-content: center;
              font-size: 12px; font-weight: 700; padding: 4px; cursor: pointer;
              background: #fff; color: #14532d; word-break: break-word; }
  .sg .cell.taken { background: #dcefe2; color: #0b3d24; cursor: default; }
  .sg .cell.mine { background: #ffd94d; color: #3d2f00; }
  .sg .cell.house { background: #14261b; color: #ffd94d; cursor: default; }
  .sg .cell.winner { outline: 3.5px solid #c81010; outline-offset: -3.5px; background: #ffe1e1 !important; }
  .winners { background: linear-gradient(135deg, #fff3b0, #ffd94d); color: #3d2f00;
             border-radius: 12px; padding: 14px; margin: 12px 0; display: none; }
  .winners h3 { margin: 0 0 8px; font-size: 18px; }
  .winners .w { font-size: 15px; padding: 5px 0; border-top: 1px dashed #b89b2e; }
  .winners .w:first-of-type { border-top: 0; }
  .legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 13px; margin: 10px 0; }
  .sw { display: inline-block; width: 14px; height: 14px; border-radius: 3px;
        border: 1px solid #9db8a6; vertical-align: -2px; margin-right: 4px; }
  table.list { width: 100%; border-collapse: collapse; font-size: 14px; }
  table.list th, table.list td { border-bottom: 1px solid #e0eae2; padding: 8px 6px;
                                 text-align: left; vertical-align: top; }
  .pill { display: inline-block; border-radius: 999px; padding: 2px 9px; font-size: 12px;
          font-weight: 800; }
  td.sq.free { background: #fff3b0; color: #7a5200; outline: 2px solid #b8860b; outline-offset: -2px; }
  .sg .cell.free { background: #fff3b0; color: #7a5200; outline: 2px solid #b8860b; outline-offset: -2px; }
  .pill.free { background: #ffe98a; color: #7a5200; }
  .free-banner { background: linear-gradient(135deg, #fff3b0, #ffd94d); color: #3d2f00;
                 border: 2px solid #b8860b; border-radius: 12px; padding: 12px 14px;
                 margin: 12px 0; font-weight: 800; }
  .free-banner button { margin-top: 8px; }
  .pill.paid { background: #c9f2d6; color: #0e5c2e; }
  .pill.owes { background: #fde8e8; color: #8a0f0f; }
  #toast { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%) translateY(90px);
           background: #14261b; color: #ffe98a; border: 1.5px solid #ffd94d; border-radius: 12px;
           padding: 13px 18px; font-weight: 700; font-size: 15px; z-index: 50;
           transition: transform .35s ease; max-width: 92vw; text-align: center;
           box-shadow: 0 8px 26px rgba(0,0,0,.5); }
  #toast.show { transform: translateX(-50%) translateY(0); }
  .hidden { display: none !important; }
  .live { color: #7ee2a0; font-weight: 800; font-size: 13px; }
  /* Slots (play money) */
  .slot-machine { background: linear-gradient(180deg, #123f27, #0b3d24); border: 3px solid #ffd94d;
                  border-radius: 18px; padding: 18px 14px; text-align: center; color: #fff; }
  .slot-title { font-size: clamp(24px, 7vw, 34px); font-weight: 900; color: #ffd94d;
                letter-spacing: 1px; text-shadow: 0 2px 0 #8a6d00; }
  .slot-playmoney { display: inline-block; background: #c81010; color: #fff; font-weight: 900;
                    border-radius: 999px; padding: 4px 14px; font-size: 13px; margin-top: 6px;
                    letter-spacing: 1px; }
  .slot-reels { display: flex; gap: 10px; justify-content: center; margin: 16px 0 6px; }
  .slot-reel { flex: 1; max-width: 150px; height: 118px; background: #fffdf2; border-radius: 14px;
               border: 3px solid #b89b2e; display: flex; align-items: center; justify-content: center;
               font-size: clamp(40px, 12vw, 62px); font-weight: 900; color: #14261b;
               box-shadow: inset 0 -14px 22px rgba(0,0,0,.14), inset 0 14px 22px rgba(0,0,0,.10);
               overflow: hidden; }
  .slot-reel.spinning { filter: blur(1.5px); }
  .slot-reel.win { border-color: #c81010; background: #ffe9a8;
                   animation: slotwin .45s ease-in-out 4 alternate; }
  @keyframes slotwin { from { transform: scale(1); } to { transform: scale(1.05); } }
  .slot-msg { min-height: 30px; font-size: 19px; font-weight: 900; color: #ffe98a; margin: 8px 0 2px; }
  .slot-balance { font-size: 17px; font-weight: 800; color: #eafff1; }
  .slot-balance b { color: #ffd94d; font-size: 21px; }
  .slot-bets { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin: 14px 0 4px; }
  .slot-bet { background: #e6efe8; color: #14532d; padding: 10px 16px; font-size: 16px; border-radius: 999px; }
  .slot-bet.sel { background: #ffd94d; color: #3d2f00; outline: 3px solid #fff; }
  .slot-spin { background: linear-gradient(180deg, #ffe98a, #ffd94d); color: #3d2f00; width: 100%;
               font-size: 24px; padding: 16px; border-radius: 14px; margin-top: 12px; letter-spacing: 2px;
               box-shadow: 0 5px 0 #8a6d00; }
  .slot-spin:active { transform: translateY(3px); box-shadow: 0 2px 0 #8a6d00; }
  .slot-spin:disabled { opacity: .55; }
  .slot-refill { background: #14703c; color: #fff; width: 100%; font-size: 18px; padding: 14px;
                 border-radius: 14px; margin-top: 12px; }
  .slot-pay { width: 100%; border-collapse: collapse; font-size: 15px; margin-top: 8px; }
  .slot-pay td { border-bottom: 1px solid #e0eae2; padding: 7px 6px; }
  .slot-pay td:last-child { text-align: right; font-weight: 900; color: #0e5c2e; }

  @media (max-width: 640px) {
    td.sq { width: 40px; height: 44px; font-size: 10px; }
    table.board th { width: 40px; font-size: 14px; }
    .sg { width: 62px; }
  }
</style>
</head>
<body>
<div class="hero" id="hero">
  <img class="logo" alt="Cream City" src="data:image/jpeg;base64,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70UL5xndBY0u4+XBZfbNkmvb13gotF3yQx43gaJ8eM8vnA8ip8v237LtPBlNDqW1xRvy/doInPYDyJPdMIB4deKxe5drPQlM1pp4bzXu3sFrKUMwPvZe4Z/mtlrGo1f0bR+3P2XzPKVW1p+vVRG+x9kfaVcnltZRW61M3w0yVVa15A+8Gx72QPoVtDTvYipWd0/Uerp5xhpfBbqYRgn7Te8eSceR3QfRct27Y9S4kWnScLBuuAfW1Zcc/ZOGNHDzGfqtc3ztLbRb0JGx3aC2xPOdy30zWFoxjAe7edjrzznrwW3Y69c8dmmvZ/7M5Z6tYU/Vbl+d+CS9k7OmyzRUDaqex01SYG7zqu9Td6OAILiHkMHA5PDHXhhcmoO0Fs40bTPp6S4xV0jC7FJZ4Q9u9xHFwwwcRjn1B5KDF3vt0v8AOZ7tcqy4TE536ud0pzgDPiJ6AD6Lr16Q8l+1ale15TfT/OfocFXyhlwoU0vHeSW1Z2vrrVd5DpiyQUMZyG1Ne7vpOvEMbhoPLmXcuq0RqfW+otZzCS/3mtuO6ctZPJmNh5eFgw0cugXQIp200u0s/wBCmk+vF+97yHuL64uf1Zt93L3BERSByBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREATJREBQgO+YA+4ygAb8oA9hhVRAMnzP4pk+Z/FEWAUIDvmAPvxQNa05a0A+YGFVFkDJ80REAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAf/9k=">
  <div class="tag">Sports squares for the whole community — pick your square, watch it live, get paid.</div>
  <div class="chips">
    <span class="chip">$5 / $10 / $25 Boards</span>
    <span class="chip">$25 Board • $2,475 Pot</span>
    <span class="chip">$50 Shotgun • $450 Pot</span>
    <span class="chip">Pays Forward &amp; Backward</span>
  </div>
</div>

<div class="wrap">
  <div class="card">
    <div class="topbar">
      <div id="whoami"><b>Welcome to Cream City</b><div class="muted">Sign up to pick squares and watch the board live.</div></div>
      <div class="row" style="flex:0 1 auto">
        <button class="btn-ghost btn-sm hidden" id="btnMyPicks">My Picks</button>
        <button class="btn-ghost btn-sm" id="btnHouse">House View</button>
        <button class="btn-ghost btn-sm hidden" id="btnLogout">Sign Out</button>
      </div>
    </div>
    <div id="liveNote" class="live hidden">● LIVE — board updates appear automatically</div>
  </div>

  <!-- Auth -->
  <div class="card" id="authCard">
    <h2 id="authTitle">Create your account</h2>
    <p class="muted">Your name shows on the squares you buy so the whole community can see the board fill up. Your email and payment details stay private.</p>
    <div id="nameRow">
      <label for="displayName">Name to show on your squares</label>
      <input id="displayName" autocomplete="name" placeholder="e.g. Jango">
    </div>
    <label for="email">Email</label>
    <input id="email" type="email" autocomplete="email" placeholder="you@example.com">
    <label for="password">Password</label>
    <input id="password" type="password" autocomplete="current-password" placeholder="At least 8 characters">
    <button class="btn-gold" id="btnAuth">Sign Up &amp; Pick Squares</button>
    <p class="muted" style="margin-top:12px">
      <a href="#" id="authToggle">Already have an account? Sign in</a>
    </p>
    <div class="err" id="authErr"></div>
  </div>

  <!-- Board list -->
  <div class="card hidden" id="boardsCard">
    <h2>Boards</h2>
    <p class="muted">Tap a board to see every square — purchased squares show the buyer's name.</p>
    <div id="boardList"></div>
  </div>

  <!-- Board detail -->
  <div class="card hidden" id="boardCard">
    <button class="btn-ghost btn-sm" id="btnBack">← All Boards</button>
    <h2 id="boardTitle" style="margin-top:10px"></h2>
    <p class="muted" id="boardMeta"></p>
    <div class="winners" id="winnersBox">
      <h3>🏆 Winners</h3>
      <div id="winnersList"></div>
    </div>
    <div class="legend">
      <span><span class="sw" style="background:#fff"></span>Open</span>
      <span><span class="sw" style="background:#dcefe2"></span>Purchased</span>
      <span><span class="sw" style="background:#ffd94d"></span>Your square</span>
      <span><span class="sw" style="background:#14261b"></span>House</span>
      <span><span class="sw" style="background:#fff3b0"></span>FREE (Omega bonus)</span>
      <span><span class="sw" style="background:#ffe1e1"></span>Winner</span>
    </div>
    <div class="free-banner hidden" id="freeSquareBanner"></div>
    <div id="boardGrid"></div>
    <p class="muted" id="boardHelp" style="margin-top:10px"></p>
    <div class="err" id="boardErr"></div>
    <div class="ok" id="boardOk"></div>

    <!-- House controls for this board -->
    <div id="houseControls" class="hidden">
      <h3>House controls</h3>
      <div class="row">
        <button class="btn-green btn-sm" id="btnDraw">🎲 Draw Numbers</button>
        <button class="btn-ghost btn-sm" id="btnCloseBoard">Close Board</button>
        <button class="btn-red btn-sm" id="btnDeleteBoard">Delete Board</button>
      </div>
      <h3>Enter score — winners announce live</h3>
      <label>Period</label>
      <select id="scorePeriod"></select>
      <div class="row">
        <div><label id="scoreTopLabel">Top team score</label><input id="scoreTop" type="number" min="0" inputmode="numeric"></div>
        <div><label id="scoreSideLabel">Side team score</label><input id="scoreSide" type="number" min="0" inputmode="numeric"></div>
      </div>
      <button class="btn-gold" id="btnScore">Post Score &amp; Announce Winners</button>
      <p class="muted" style="margin-top:8px">House: tap a purchased square to mark payment or release it. Tap an open square to move the house square there.</p>
    </div>
  </div>

  <!-- My picks -->
  <div class="card hidden" id="myCard">
    <h2>My Picks</h2>
    <div id="mySummary"></div>
    <div id="myList"></div>
  </div>

  <!-- How to pay -->
  <div class="card hidden" id="payCard">
    <h2>💸 My Payments / How to Pay</h2>
    <div id="payBody"></div>
  </div>

  <!-- Contest tabs -->
  <div class="card hidden" id="tabsCard">
    <div class="row" id="tabRow">
      <button class="btn-green btn-sm" data-tab="squares">Squares</button>
      <button class="btn-ghost btn-sm" data-tab="pickem">Pick'em</button>
      <button class="btn-ghost btn-sm" data-tab="parlay">Parlay</button>
      <button class="btn-ghost btn-sm" data-tab="fantasy">Fantasy</button>
      <button class="btn-ghost btn-sm" data-tab="slots">🎰 Slots</button>
    </div>
  </div>

  <!-- Pick'em -->
  <div class="card hidden" id="pickemCard">
    <h2>🏈 Weekly Pick'em Ticket</h2>
    <p class="muted">Pick the winner of every game. <b>Winner takes all</b> — most correct picks takes the whole pot. Tiebreaker: total points in the last game of the week (Monday night). Still tied after the tiebreaker? The tied players split the pot. Picks lock at the first kickoff of the week.</p>
    <div id="pickemList"></div>
    <div id="pickemDetail"></div>
  </div>

  <!-- Parlay -->
  <div class="card hidden" id="parlayCard">
    <h2>🎯 Parlay Contest vs the Spread</h2>
    <p class="muted">Pick your teams against the point spread. Hit them all and you split the pot with any other perfect tickets; if nobody's perfect, most covers wins (pushes don't count against you). This is a peer-to-peer pot contest — the house doesn't bank bets or pay odds. Picks lock at the earliest kickoff among your picked games.</p>
    <div id="parlayList"></div>
    <div id="parlayDetail"></div>
  </div>

  <!-- Fantasy -->
  <div class="card hidden" id="fantasyCard">
    <h2>🏆 Fantasy Football League</h2>
    <p class="muted">Fresh league, snake draft right here in Cream City. Starters: QB, RB, RB, WR, WR, TE, FLEX, K, D/ST plus bench. Weekly points are entered by the house; standings and matchups update automatically.</p>
    <div id="fantasyList"></div>
    <div id="fantasyDetail"></div>
  </div>

  <!-- Slots (play money only) -->
  <div class="card hidden" id="slotsCard">
    <div class="slot-machine">
      <div class="slot-title">🎰 CREAM CITY SLOTS</div>
      <div><span class="slot-playmoney">PLAY MONEY ONLY</span></div>
      <p style="margin-top:8px; font-size:14px; color:#eafff1">Credits are fake and have no cash value. No real-money wagering, no payouts — just for fun.</p>
      <p style="margin-top:6px; font-size:16px; font-weight:900; color:#ffe98a">Ω Ω Ω wins a FREE square on the open board!</p>
      <div class="free-banner hidden" id="slotFreeStatus" style="text-align:left"></div>
      <div class="slot-reels">
        <div class="slot-reel" id="reel0">7</div>
        <div class="slot-reel" id="reel1">Ω</div>
        <div class="slot-reel" id="reel2">💎</div>
      </div>
      <div class="slot-msg" id="slotMsg">Pick your bet and hit SPIN!</div>
      <div class="slot-balance">Balance: <b id="slotBalance">—</b> play credits</div>
      <div style="margin-top:4px; font-size:15px; font-weight:800; color:#ffe98a" id="slotWeekly"></div>
      <div class="free-banner hidden" id="slotLock" style="text-align:left"></div>
      <div class="slot-bets" id="slotBets"></div>
      <button class="slot-spin" id="btnSpin">SPIN</button>
      <button class="slot-refill hidden" id="btnRefill">Broke? Tap for 1,000 free play credits</button>
      <p style="margin-top:10px; font-size:13px; color:#cfe8d8" id="slotStats"></p>
    </div>
    <h3>Paytable (times your bet)</h3>
    <table class="slot-pay" id="slotPaytable"></table>
    <p class="muted" style="margin-top:8px">New players start with 1,000 free play credits. Run out and the free refill button appears. Your balance is saved to your account. Three Omegas (ΩΩΩ) also wins one FREE square on the open board — one per person per board and once a week; if no board is open it banks for the next board. Each player gets 6 spins a week, resetting Monday. Spins lock once the board numbers are pulled Saturday night — no spinning for a free square after the numbers are out — and reopen Monday. Three 7s pays credits only.</p>
  </div>

  <!-- House / admin -->
  <div class="card hidden" id="houseCard">
    <h2>House View</h2>
    <div id="houseAuth">
      <p class="muted" id="houseAuthNote">Enter the house passcode.</p>
      <label for="housePass">House passcode</label>
      <input id="housePass" type="password" autocomplete="current-password">
      <button class="btn-gold" id="btnHouseLogin">Open House View</button>
      <div class="err" id="houseErr"></div>
    </div>
    <div id="housePanel" class="hidden">
      <h3>🔔 House notifications <span id="notifBadge"></span></h3>
      <p class="muted" id="emailAlertStatus"></p>
      <div id="notifList"></div>
      <button class="btn-ghost btn-sm" id="btnNotifSeen" style="margin-top:8px">Mark all seen</button>

      <h3 style="margin-top:22px">Create a board</h3>
      <label>Board type</label>
      <select id="newType">
        <option value="main">Main board — 100 squares</option>
        <option value="shotgun">Shotgun board — 10 squares</option>
      </select>
      <label>Square price (lowest $5)</label>
      <div class="row">
        <select id="newPricePreset">
          <option value="5">$5 a square — $495 pot</option>
          <option value="10">$10 a square — $990 pot</option>
          <option value="25" selected>$25 a square — $2,475 pot</option>
          <option value="50">$50 a square — $4,950 pot</option>
          <option value="custom">Custom amount…</option>
        </select>
        <input id="newPriceCustom" type="number" min="5" inputmode="numeric" placeholder="Custom $ (min $5)" style="display:none">
      </div>
      <p class="muted">Payouts scale with the price: a $10 board pays Q1 $120/$40, Half $150/$50, Q3 $120/$40, Final $350/$120. Shotgun boards use the same price choices (pot = 9 × price).</p>
      <label>Sport</label>
      <select id="newSport">
        <option value="football">Football</option>
        <option value="basketball">Basketball</option>
        <option value="baseball">Baseball</option>
        <option value="boxing">Boxing</option>
        <option value="golf">Golf</option>
        <option value="college_football">College Football</option>
        <option value="college_basketball">College Basketball</option>
        <option value="college_baseball">College Baseball</option>
        <option value="horse_racing">Horse Racing</option>
        <option value="other">Other</option>
      </select>
      <div id="gamePicker">
        <label>Pick a scheduled game (optional — or type teams manually below)</label>
        <button class="btn-green btn-sm" id="btnLoadGames" type="button">📅 Load Upcoming Games</button>
        <input id="gameFilter" placeholder="Filter by team name…" style="margin-top:8px">
        <div id="gameList" style="max-height:300px;overflow-y:auto;margin-top:8px"></div>
        <p class="muted" id="pickedGameNote"></p>
      </div>
      <label>Board title</label>
      <input id="newTitle" placeholder="e.g. Sunday Night Main Board">
      <div class="row">
        <div><label>Team / name across the top</label><input id="newTeamTop" placeholder="e.g. Chiefs"></div>
        <div><label>Team / name down the side</label><input id="newTeamSide" placeholder="e.g. Bengals"></div>
      </div>
      <button class="btn-gold" id="btnCreateBoard">Create Board</button>

      <h3 style="margin-top:22px">Create a pick'em ticket</h3>
      <div class="row">
        <div><label>NFL week (blank = current)</label><input id="pkWeek" type="number" min="1" max="18" inputmode="numeric"></div>
        <div><label>Entry fee ($)</label><input id="pkFee" type="number" min="0" value="10" inputmode="numeric"></div>
      </div>
      <button class="btn-gold" id="btnCreatePickem">Create Pick'em from NFL Schedule</button>

      <h3 style="margin-top:22px">Create a parlay contest</h3>
      <div class="row">
        <div><label>NFL week (blank = current)</label><input id="plWeek" type="number" min="1" max="18" inputmode="numeric"></div>
        <div><label>Entry fee ($)</label><input id="plFee" type="number" min="0" value="10" inputmode="numeric"></div>
        <div><label>Picks required</label>
          <select id="plPicks"><option>3</option><option>4</option><option>5</option></select></div>
      </div>
      <p class="muted">Live point spreads load from ESPN when available; you can edit any line in the contest before it locks (edited lines show as house-set).</p>
      <button class="btn-gold" id="btnCreateParlay">Create Parlay Contest with Live Spreads</button>

      <h3 style="margin-top:22px">Create a fantasy league</h3>
      <label>League name</label>
      <input id="ffName" placeholder="e.g. Cream City Fantasy League">
      <div class="row">
        <div><label>Teams</label><input id="ffTeams" type="number" min="4" max="16" value="8" inputmode="numeric"></div>
        <div><label>Entry fee ($)</label><input id="ffFee" type="number" min="0" value="25" inputmode="numeric"></div>
      </div>
      <label>Draft date / note</label>
      <input id="ffNote" placeholder="e.g. Draft Sunday 7 PM CT — be online">
      <button class="btn-gold" id="btnCreateFantasy">Create Fantasy League</button>

      <h3 style="margin-top:22px">Signed-up customers</h3>
      <div id="signedUpList"></div>

      <h3 style="margin-top:22px">Payment instructions (shown to customers)</h3>
      <p class="muted">Where customers send money. A payment link (https://…) shows customers a tappable pay button.</p>
      <div class="row">
        <div><label>Method 1</label><input id="payMethod1" placeholder="e.g. Zelle"></div>
        <div><label>Send to</label><input id="payDest1" placeholder="email, phone, or $Cashtag"></div>
      </div>
      <div class="row">
        <div><label>Method 2 (optional)</label><input id="payMethod2" placeholder="e.g. Jim"></div>
        <div><label>Send to</label><input id="payDest2" placeholder="payment link, $Cashtag, email…"></div>
      </div>
      <button class="btn-gold" id="btnSavePaySettings">Save Payment Instructions</button>

      <h3 style="margin-top:22px">Associate house code</h3>
      <p class="muted" id="associateStatus"></p>
      <p class="muted">A second code that opens House View, so your associate never needs your own code. Set it here, change it anytime, or clear it to shut your associate out.</p>
      <label for="associatePass">Associate code (at least 6 characters)</label>
      <input id="associatePass" type="password" autocomplete="new-password" placeholder="Type the associate code">
      <button class="btn-gold" id="btnSaveAssociate">Save Associate Code</button>
      <button class="btn-ghost btn-sm" id="btnClearAssociate" style="margin-top:8px">Remove Associate Code</button>
      <div class="err" id="associateErr"></div>

      <h3 style="margin-top:22px">Slots spin lock</h3>
      <div id="spinLockHouse"></div>

      <h3 style="margin-top:22px">Free squares (Omega bonus)</h3>
      <div id="freeSquareList"></div>

      <h3 style="margin-top:22px">Payment collector</h3>
      <div id="collectorSummary"></div>
      <div id="collectorList"></div>
      <button class="btn-ghost btn-sm" id="btnHouseLogout" style="margin-top:14px">Lock House View</button>
    </div>
  </div>
</div>

<div id="toast"></div>

<script>
var state = { user: null, admin: false, adminConfigured: true, associateConfigured: false, boards: [], currentBoardId: null, authMode: 'signup', payment: null, freeArmed: false };
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function money(n) { return '$' + Number(n).toLocaleString('en-US'); }
function fmtCT(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    }).format(new Date(iso));
  } catch (e) { return ''; }
}
function toast(msg) {
  var t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show'); }, 4200);
}
function showErr(id, msg) { var e = $(id); e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
function api(path, opts) {
  opts = opts || {};
  return fetch(path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (data) {
      if (!r.ok) { var e = new Error(data.error || 'Something went wrong.'); e.data = data; throw e; }
      return data;
    });
  });
}

/* Money rain in the hero */
(function rain() {
  var hero = $('hero');
  for (var i = 0; i < 26; i++) {
    var b = document.createElement('span');
    b.className = 'bill';
    b.textContent = '$';
    b.style.left = Math.random() * 100 + '%';
    b.style.fontSize = (14 + Math.random() * 26) + 'px';
    b.style.animationDuration = (2.6 + Math.random() * 3.4) + 's';
    b.style.animationDelay = (Math.random() * 4) + 's';
    hero.appendChild(b);
  }
})();

function renderWho() {
  if (state.user) {
    $('whoami').innerHTML = '<b>Welcome, ' + esc(state.user.displayName) + '</b>' +
      '<div class="muted">' + esc(state.user.email) + '</div>';
    $('authCard').classList.add('hidden');
    $('boardsCard').classList.remove('hidden');
    $('tabsCard').classList.remove('hidden');
    $('btnMyPicks').classList.remove('hidden');
    $('btnLogout').classList.remove('hidden');
    $('liveNote').classList.remove('hidden');
  } else {
    $('whoami').innerHTML = '<b>Welcome to Cream City</b>' +
      '<div class="muted">Sign up to pick squares and watch the board live.</div>';
    $('authCard').classList.remove('hidden');
    $('boardsCard').classList.add('hidden');
    $('tabsCard').classList.add('hidden');
    $('pickemCard').classList.add('hidden');
    $('parlayCard').classList.add('hidden');
    $('fantasyCard').classList.add('hidden');
    $('slotsCard').classList.add('hidden');
    $('boardCard').classList.add('hidden');
    $('myCard').classList.add('hidden');
    $('payCard').classList.add('hidden');
    $('btnMyPicks').classList.add('hidden');
    $('btnLogout').classList.add('hidden');
    $('liveNote').classList.add('hidden');
  }
  $('houseControls').classList.toggle('hidden', !state.admin);
  $('houseAuth').classList.toggle('hidden', state.admin);
  $('housePanel').classList.toggle('hidden', !state.admin);
  if (!state.adminConfigured) {
    $('houseAuthNote').textContent = 'First time here: set the house passcode. Only the house should do this.';
    $('btnHouseLogin').textContent = 'Set House Passcode';
  }
}

function loadMe() {
  return api('/api/me').then(function (d) {
    state.user = d.user; state.admin = d.admin; state.adminConfigured = d.adminConfigured;
    state.associateConfigured = !!d.associateConfigured; renderAssociateStatus();
    renderWho();
    if (state.user || state.admin) { loadBoards(); connectLive(); }
    if (state.user) loadPaymentInfo();
    if (state.admin) loadCollector();
  });
}

function loadBoards() {
  return api('/api/boards').then(function (d) {
    state.boards = d.boards;
    var html = '';
    d.boards.forEach(function (b) {
      var open = (b.totalSquares - 1) - (b.claimed != null ? b.claimed : b.sold);
      html += '<button class="boardlink" data-board="' + b.id + '">' +
        '<div class="t">' + esc(b.title) + '</div>' +
        '<div class="muted">' + esc(b.sportLabel) +
        (b.teamTop || b.teamSide ? ' • ' + esc(b.teamTop) + ' vs ' + esc(b.teamSide) : '') +
        (b.gameTime ? ' • 🕐 ' + esc(fmtCT(b.gameTime)) : '') +
        ' • ' + money(b.price) + '/square • ' + money(b.pot) + ' pot</div>' +
        '<div class="muted">' + b.sold + ' purchased' +
        (b.freeSquares ? ' • ' + b.freeSquares + ' FREE' : '') +
        ' • ' + open + ' open • 1 house square' +
        (b.status !== 'open' ? ' • CLOSED' : '') +
        (b.numbersTop || b.numbers ? ' • numbers drawn' : '') + '</div></button>';
    });
    $('boardList').innerHTML = html || '<p class="muted">No boards yet. The house creates boards in House View.</p>';
    Array.prototype.forEach.call(document.querySelectorAll('[data-board]'), function (el) {
      el.addEventListener('click', function () { openBoard(Number(el.getAttribute('data-board'))); });
    });
    if (state.currentBoardId) {
      var cur = d.boards.filter(function (b) { return b.id === state.currentBoardId; })[0];
      if (cur) renderBoard(cur);
    }
  }).catch(function () {});
}

function winnerSquares(b) {
  var set = {};
  (b.winners || []).forEach(function (w) {
    if (w.forward) set[w.forward.square] = true;
    if (w.backward) set[w.backward.square] = true;
    if (w.shotgun) set[w.shotgun.square] = true;
  });
  return set;
}

function renderWinners(b) {
  var box = $('winnersBox');
  if (!b.winners || !b.winners.length) { box.style.display = 'none'; return; }
  var html = '';
  b.winners.forEach(function (w) {
    html += '<div class="w"><b>' + esc(w.label) + '</b> — ' +
      esc(b.teamTop || 'Top') + ' ' + w.scoreTop + ', ' + esc(b.teamSide || 'Side') + ' ' + w.scoreSide;
    if (!w.drawn) {
      html += '<br>Numbers not drawn yet — winners show after the draw.';
    } else if (w.forward) {
      html += '<br>Forward: <b>' + esc(w.forward.name) + '</b> wins <b>' + money(w.forward.amount) + '</b>' +
        (w.sameSquare
          ? '<br>Backward: same square — <b>' + esc(w.backward.name) + '</b> also wins <b>' + money(w.backward.amount) + '</b>'
          : '<br>Backward: <b>' + esc(w.backward.name) + '</b> wins <b>' + money(w.backward.amount) + '</b>');
    } else if (w.shotgun) {
      html += '<br>Winning number <b>' + w.shotgun.digit + '</b>: <b>' + esc(w.shotgun.name) +
        '</b> wins <b>' + money(w.shotgun.amount) + '</b>';
    }
    html += '</div>';
  });
  $('winnersList').innerHTML = html;
  box.style.display = 'block';
}

function renderBoard(b) {
  state.currentBoardId = b.id;
  $('boardCard').classList.remove('hidden');
  $('boardTitle').textContent = b.title;
  var open = (b.totalSquares - 1) - (b.claimed != null ? b.claimed : b.sold);
  $('boardMeta').textContent = b.sportLabel +
    (b.teamTop || b.teamSide ? ' • ' + b.teamTop + ' (top) vs ' + b.teamSide + ' (side)' : '') +
    (b.gameTime ? ' • 🕐 ' + fmtCT(b.gameTime) + (b.gameLabel ? ' (' + b.gameLabel + ')' : '') : '') +
    ' • ' + money(b.price) + ' a square • ' + money(b.pot) + ' pot • ' +
    b.sold + ' purchased' + (b.freeSquares ? ', ' + b.freeSquares + ' FREE' : '') +
    ', ' + open + ' open' + (b.status !== 'open' ? ' • CLOSED' : '');
  renderWinners(b);
  renderFreeBanner(b);
  var bySquare = {};
  b.claims.forEach(function (c) { bySquare[c.square] = c; });
  var wins = winnerSquares(b);
  var html = '';
  if (b.type === 'main') {
    html += '<div class="gridwrap"><table class="board"><tr><th></th>';
    for (var col = 0; col < 10; col++) {
      html += '<th>' + (b.numbersTop ? b.numbersTop[col] : '?') + '</th>';
    }
    html += '</tr>';
    for (var row = 0; row < 10; row++) {
      html += '<tr><th>' + (b.numbersSide ? b.numbersSide[row] : '?') + '</th>';
      for (var c2 = 0; c2 < 10; c2++) {
        var sq = row * 10 + c2;
        html += cellHtml(b, sq, bySquare[sq], wins[sq], 'td');
      }
      html += '</tr>';
    }
    html += '</table></div>';
    $('boardHelp').textContent = 'Tap an open square to buy it for ' + money(b.price) +
      '. Pays forward and backward: ' + b.periodLabels.map(function (l, i) {
        return l + ' ' + money(b.payouts[i][0]) + '/' + money(b.payouts[i][1]);
      }).join(' • ') + '.';
  } else {
    html += '<div class="shotgun">';
    for (var i = 0; i < 10; i++) {
      var claim = bySquare[i];
      var cls = 'cell' + (i === b.houseSquare ? ' house' : claim ? (claim.free ? ' free' : claim.mine ? ' mine' : ' taken') : ' open') +
        (wins[i] ? ' winner' : '');
      var label = i === b.houseSquare ? 'HOUSE' : claim ? esc(claim.name) + (claim.free ? ' FREE' : '') : 'OPEN';
      html += '<div class="sg"><div class="num">' + (b.numbers ? b.numbers[i] : '?') + '</div>' +
        '<div class="' + cls + '" data-sq="' + i + '">' + label + '</div></div>';
    }
    html += '</div>';
    $('boardHelp').textContent = 'Tap an open square to buy it for ' + money(b.price) +
      '. Winner each period is the last digit of the combined score. Pays: ' +
      b.periodLabels.map(function (l, i) { return l + ' ' + money(b.payouts[i]); }).join(' • ') + '.';
  }
  $('boardGrid').innerHTML = html;
  Array.prototype.forEach.call($('boardGrid').querySelectorAll('[data-sq]'), function (el) {
    el.addEventListener('click', function () { squareTapped(b, Number(el.getAttribute('data-sq'))); });
  });
  var sel = $('scorePeriod');
  sel.innerHTML = b.periodLabels.map(function (l, i) {
    return '<option value="' + i + '">' + esc(l) + '</option>';
  }).join('');
  $('scoreTopLabel').textContent = (b.teamTop || 'Top team') + ' score';
  $('scoreSideLabel').textContent = (b.teamSide || 'Side team') + ' score';
  $('btnCloseBoard').textContent = b.status === 'open' ? 'Close Board' : 'Reopen Board';
  $('houseControls').classList.toggle('hidden', !state.admin);
}

function cellHtml(b, sq, claim, isWinner, tag) {
  var cls = 'sq ' + (sq === b.houseSquare ? 'house' : claim ? (claim.free ? 'free' : claim.mine ? 'mine' : 'taken') : 'open') +
    (isWinner ? ' winner' : '');
  var label = sq === b.houseSquare ? 'HOUSE' : claim ? esc(claim.name) + (claim.free ? ' FREE' : '') : '';
  return '<' + tag + ' class="' + cls + '" data-sq="' + sq + '">' + label + '</' + tag + '>';
}

function renderFreeBanner(b) {
  var el = $('freeSquareBanner');
  var fs = b.freeSquare;
  if (!fs || !fs.pending || b.status !== 'open') {
    el.classList.add('hidden');
    el.innerHTML = '';
    if (!fs || !fs.pending) state.freeArmed = false;
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = 'ΩΩΩ BONUS: You have a FREE square credit!' +
    '<div style="font-weight:600; margin-top:4px">' +
    (state.freeArmed
      ? 'Now tap any open square below to claim it FREE. Nothing owed.'
      : 'Tap the button, then pick your square. Nothing owed.') +
    '</div><button class="btn-green btn-sm" id="btnUseFree">' +
    (state.freeArmed ? 'Cancel — buy normally instead' : 'Use my FREE square') + '</button>';
  $('btnUseFree').addEventListener('click', function () {
    state.freeArmed = !state.freeArmed;
    renderFreeBanner(b);
  });
}

function openBoard(id) {
  api('/api/boards/' + id).then(function (d) {
    renderBoard(d.board);
    $('boardCard').scrollIntoView({ behavior: 'smooth' });
  }).catch(function (e) { toast(e.message); });
}

function squareTapped(b, sq) {
  showErr('boardErr', '');
  var claim = b.claims.filter(function (c) { return c.square === sq; })[0];
  if (state.admin && claim && claim.free) {
    if (window.confirm('Square held by ' + claim.name + ' — FREE Omega bonus square, nothing owed. Release it and cancel the bonus?')) {
      api('/api/admin/boards/' + b.id + '/cancel-claim', { method: 'POST', body: { square: sq } })
        .then(function () { toast('Free square released and bonus cancelled.'); loadBoards(); loadCollector(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    }
    return;
  }
  if (state.admin && claim) {
    var action = window.prompt(
      'Square held by ' + claim.name + (claim.paid ? ' (PAID' + (claim.payMethod ? ' via ' + claim.payMethod : '') + ')' : ' (UNPAID)') +
      '.\\nType a payment method (Cash App, Zelle, or other electronic) to mark PAID,\\ntype UNPAID to mark unpaid, or RELEASE to free the square.');
    if (!action) return;
    action = action.trim();
    if (/^release$/i.test(action)) {
      api('/api/admin/boards/' + b.id + '/cancel-claim', { method: 'POST', body: { square: sq } })
        .then(function () { toast('Square released.'); loadBoards(); loadCollector(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    } else if (/^unpaid$/i.test(action)) {
      api('/api/admin/boards/' + b.id + '/payment', { method: 'POST', body: { square: sq, paid: false } })
        .then(function () { toast('Marked unpaid.'); loadBoards(); loadCollector(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    } else {
      api('/api/admin/boards/' + b.id + '/payment', { method: 'POST', body: { square: sq, paid: true, method: action } })
        .then(function () { toast('Payment recorded.'); loadBoards(); loadCollector(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    }
    return;
  }
  if (state.admin && !claim && sq !== b.houseSquare) {
    if (window.confirm('Move the HOUSE square here?')) {
      api('/api/admin/boards/' + b.id + '/house', { method: 'POST', body: { square: sq } })
        .then(function () { loadBoards(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    }
    return;
  }
  if (!state.user) { toast('Sign up or sign in to pick a square.'); window.scrollTo(0, 0); return; }
  if (sq === b.houseSquare) { toast('That is the house square.'); return; }
  if (claim && claim.mine) {
    if (window.confirm(claim.free
      ? 'Remove your FREE square? Your free square credit goes back to waiting so you can pick another square.'
      : 'Remove your pick from this square?')) {
      api('/api/boards/' + b.id + '/unclaim', { method: 'POST', body: { square: sq } })
        .then(function (d) { state.freeArmed = false; renderBoard(d.board); loadBoards(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    }
    return;
  }
  if (claim) { toast('That square is already purchased by ' + claim.name + '.'); return; }
  if (state.freeArmed && b.freeSquare && b.freeSquare.pending) {
    if (window.confirm('Claim this square FREE with your Omega bonus? Nothing owed.')) {
      api('/api/boards/' + b.id + '/claim', { method: 'POST', body: { square: sq, free: true } })
        .then(function (d) {
          state.freeArmed = false;
          renderBoard(d.board); loadBoards();
          if (d.payment) { state.payment = d.payment; renderPayment(); }
          toast('FREE square is yours. Nothing owed!');
        })
        .catch(function (e) { showErr('boardErr', e.message); loadBoards(); });
    }
    return;
  }
  if (window.confirm('Buy this square for ' + money(b.price) + '?')) {
    api('/api/boards/' + b.id + '/claim', { method: 'POST', body: { square: sq } })
      .then(function (d) {
        renderBoard(d.board); loadBoards();
        if (d.payment) { state.payment = d.payment; renderPayment(); }
        toast('Square is yours! ' + payLine(b.price));
        $('payCard').scrollIntoView({ behavior: 'smooth' });
      })
      .catch(function (e) { showErr('boardErr', e.message); loadBoards(); });
  }
}

function payLine(amount) {
  var methods = (state.payment && state.payment.methods) || [];
  var m = methods[0];
  if (!m) return 'Pay the house ' + money(amount) + '.';
  var line = 'Send ' + money(amount) + ' via ' + m.method + ' to ' + m.destination +
    ' — put your display name in the memo.';
  var link = methods.filter(function (x) { return (x.destination.indexOf('http://') === 0 || x.destination.indexOf('https://') === 0); })[0];
  if (link) line += ' Or tap "Pay with ' + link.method + '" in How to Pay and enter ' + money(amount) + '.';
  return line;
}
function copyDest(dest, btn) {
  function done() { if (btn) { btn.textContent = 'Copied!'; setTimeout(function () { btn.textContent = 'Copy'; }, 1600); } }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(dest).then(done).catch(function () { toast(dest); });
  } else {
    var ta = document.createElement('textarea');
    ta.value = dest; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast(dest); }
    document.body.removeChild(ta);
  }
}
function renderPayment() {
  var p = state.payment;
  if (!state.user || !p) { $('payCard').classList.add('hidden'); return; }
  $('payCard').classList.remove('hidden');
  var html = '';
  if (p.owed > 0) {
    html += '<p><b>You owe: ' + money(p.owed) + '</b></p>';
    if (p.items && p.items.length) {
      html += '<table class="list"><tr><th>For</th><th>Amount</th></tr>' +
        p.items.map(function (i) {
          return '<tr><td>' + esc(i.label) + '</td><td>' + money(i.amount) + '</td></tr>';
        }).join('') + '</table>';
    }
  } else {
    html += '<p><b>You are paid up.</b> Nothing owed right now.</p>';
  }
  if (p.paidTotal > 0) html += '<p class="muted">Paid so far: ' + money(p.paidTotal) + '</p>';
  if (p.methods && p.methods.length) {
    var hasMemoMethod = false;
    p.methods.forEach(function (m) {
      if ((m.destination.indexOf('http://') === 0 || m.destination.indexOf('https://') === 0)) {
        html += '<div style="margin-top:12px">' +
          (p.owed > 0
            ? '<p><b>Pay ' + money(p.owed) + ' with ' + esc(m.method) + '</b> — enter ' +
              money(p.owed) + ' on the ' + esc(m.method) + ' page.</p>'
            : '<p><b>Pay with ' + esc(m.method) + '</b> when you owe.</p>') +
          '<p><a class="btn-gold" style="display:inline-block;text-decoration:none;padding:10px 18px;border-radius:10px" ' +
          'href="' + esc(m.destination) + '" target="_blank" rel="noopener noreferrer">Pay with ' +
          esc(m.method) + '</a> ' +
          '<button class="btn-ghost btn-sm" data-copy="' + esc(m.destination) + '">Copy link</button></p>' +
          '<p class="muted">On ' + esc(m.method) + ', use the same name/email as your Cream City account if asked.</p></div>';
      } else {
        hasMemoMethod = true;
        html += '<p style="margin-top:10px">Send via <b>' + esc(m.method) + '</b> to <b>' + esc(m.destination) + '</b> ' +
          '<button class="btn-ghost btn-sm" data-copy="' + esc(m.destination) + '">Copy</button></p>';
      }
    });
    if (hasMemoMethod) html += '<p class="muted">' + esc(p.memoNote) + '</p>';
  } else {
    html += '<p class="muted">Ask the house where to send payment.</p>';
  }
  $('payBody').innerHTML = html;
  Array.prototype.forEach.call($('payBody').querySelectorAll('[data-copy]'), function (b) {
    b.addEventListener('click', function () { copyDest(b.getAttribute('data-copy'), b); });
  });
}
function loadPaymentInfo() {
  if (!state.user) { state.payment = null; renderPayment(); return; }
  api('/api/payment-info').then(function (d) {
    state.payment = d; renderPayment();
  }).catch(function () {});
}

function loadMyPicks() {
  api('/api/my').then(function (d) {
    $('myCard').classList.remove('hidden');
    if (d.payment) { state.payment = d.payment; renderPayment(); }
    $('mySummary').innerHTML = '<p><b>You owe: ' + money(d.totalOwed != null ? d.totalOwed : d.owed) +
      '</b> (squares, contests &amp; fantasy) • Paid so far: ' + money(d.paidTotal) + '</p>' +
      '<p class="muted">' + esc(payLine(d.totalOwed != null ? d.totalOwed : d.owed)) + '</p>';
    if (!d.picks.length) { $('myList').innerHTML = '<p class="muted">No squares yet — pick one from a board above.</p>'; return; }
    var html = '<table class="list"><tr><th>Board</th><th>Square</th><th>Price</th><th>Status</th></tr>';
    d.picks.forEach(function (p) {
      html += '<tr><td>' + esc(p.title) + '</td><td>#' + (p.square + 1) + '</td><td>' +
        (p.is_free ? 'FREE' : money(p.price)) + '</td><td>' +
        (p.is_free ? '<span class="pill free">FREE Ω</span>'
          : p.paid ? '<span class="pill paid">PAID</span>' : '<span class="pill owes">OWES</span>') + '</td></tr>';
    });
    $('myList').innerHTML = html + '</table>';
    $('myCard').scrollIntoView({ behavior: 'smooth' });
  }).catch(function (e) { toast(e.message); });
}

function setSpinLock(locked) {
  api("/api/admin/slots/spin-lock", { method: "POST", body: { locked: locked } })
    .then(function (d) {
      toast(d.spinLock.locked ? "🔒 Slot spins locked for this week." : "🔓 Slot spins open.");
      loadCollector();
      if (slotState.loaded) loadSlotsStatsOnly();
    })
    .catch(function (e) { toast(e.message); });
}

function loadCollector() {
  if (!state.admin) return;
  api('/api/admin/collector').then(function (d) {
    var ps = d.paymentSettings || [];
    if (ps[0]) { $('payMethod1').value = ps[0].method; $('payDest1').value = ps[0].destination; }
    if (ps[1]) { $('payMethod2').value = ps[1].method; $('payDest2').value = ps[1].destination; }
    $('collectorSummary').innerHTML =
      '<p><b>Collected: ' + money(d.collected) + '</b> • Still outstanding: <b>' + money(d.outstanding) + '</b></p>' +
      ((d.paymentMethods || []).length
        ? '<p class="muted">Customers are told to send via ' +
          d.paymentMethods.map(function (m) { return esc(m.method) + ' to ' + esc(m.destination); }).join(' or ') + '.</p>'
        : '<p class="muted">No payment destination set — customers see "ask the house".</p>') +
      d.boards.map(function (b) {
        return '<p class="muted">' + esc(b.title) + ': ' + b.sold + '/' + b.sellable + ' sold' +
          (b.freeSquares ? ' • ' + b.freeSquares + ' FREE' : '') + ' • collected ' +
          money(b.collected) + ' • outstanding ' + money(b.outstanding) + '</p>';
      }).join('');
    (d.contests || []).forEach(function (c) {
      $('collectorSummary').innerHTML += '<p class="muted">' +
        (c.kind === 'pickem' ? 'Pick\\'em' : 'Parlay') + ' — ' + esc(c.title) + ': ' +
        c.entries + ' entered • pot ' + money(c.pot) + ' • collected ' + money(c.collected) +
        ' • outstanding ' + money(c.outstanding) + '</p>';
    });
    (d.fantasy || []).forEach(function (l) {
      $('collectorSummary').innerHTML += '<p class="muted">Fantasy — ' + esc(l.name) + ': ' +
        l.teams + ' teams • pot ' + money(l.pot) + ' • collected ' + money(l.collected) +
        ' • outstanding ' + money(l.outstanding) + '</p>';
    });
    var notes = d.notifications || { unseen: 0, items: [] };
    var badge = notes.unseen ? ' (' + notes.unseen + ' new)' : '';
    $('notifBadge').textContent = badge;
    $('btnHouse').textContent = 'House View' + badge;
    var ea = d.emailAlerts || {};
    $('emailAlertStatus').textContent = ea.configured
      ? '📧 Email alerts ON — Omega hits and signups email to ' + (ea.recipient || 'the house') + '.'
      : '📧 Email alerts not configured yet — set RESEND_API_KEY on Railway to email Omega hits and signups to ' + (ea.recipient || 'the house') + '.';
    if (!notes.items.length) {
      $('notifList').innerHTML = '<p class="muted">No alerts yet. Omega hits and new player signups will show here.</p>';
    } else {
      var nh = '<table class="list"><tr><th>Alert</th><th>When</th></tr>';
      notes.items.forEach(function (n) {
        var icon = n.kind === 'omega_hit' ? 'ΩΩΩ ' : '👋 ';
        nh += '<tr' + (n.seen ? '' : ' style="font-weight:bold"') + '><td>' + icon +
          '<b>' + esc(n.displayName) + '</b> — ' + esc(n.detail) + '</td><td>' +
          new Date(n.createdAt).toLocaleString() + '</td></tr>';
      });
      $('notifList').innerHTML = nh + '</table>';
    }
    var su = d.signedUp || [];
    if (!su.length) {
      $('signedUpList').innerHTML = '<p class="muted">Nobody has signed up yet.</p>';
    } else {
      var sh = '<table class="list"><tr><th>Customer</th><th>Signed up</th><th>Squares</th></tr>';
      su.forEach(function (u) {
        sh += '<tr><td><b>' + esc(u.displayName) + '</b><br><span class="muted">' + esc(u.email) + '</span></td>' +
          '<td>' + new Date(u.createdAt).toLocaleDateString() + '</td><td>' + u.squares + '</td></tr>';
      });
      $('signedUpList').innerHTML = sh + '</table>' +
        '<p class="muted">' + su.length + ' customer(s) signed up. Customers appear here as soon as they create an account, even before they pick squares.</p>';
    }
    var lock = d.spinLock || {};
    var lockNote = lock.locked
      ? "🔒 LOCKED — no slot spins for the rest of this week. Spins reopen Monday."
      : "🔓 Open — players can spin (6 each this week). Spins lock automatically when you pull the board numbers.";
    if (lock.boardTitle && lock.drawnAt) {
      lockNote += " Numbers pulled on " + lock.boardTitle + " (" +
        new Date(lock.drawnAt).toLocaleString() + ").";
    }
    if (lock.override) {
      lockNote += " House override is ON for this week (" +
        (lock.override.locked ? "forced locked" : "forced open") + ").";
    }
    $("spinLockHouse").innerHTML = "<p>" + esc(lockNote) + "</p>" +
      "<p class=muted>Unlock if numbers were pulled by mistake or on a test board. " +
      "The override lasts this week only; pulling numbers again re-locks spins.</p>" +
      (lock.locked
        ? "<button class='btn-gold btn-sm' id='btnSpinUnlock'>Unlock spins for this week</button> "
        : "<button class='btn-red btn-sm' id='btnSpinLockNow'>Lock spins now</button> ") +
      (lock.override
        ? "<button class='btn-ghost btn-sm' id='btnSpinLockAuto'>Back to automatic</button>"
        : "");
    var unlockBtn = $("btnSpinUnlock");
    if (unlockBtn) unlockBtn.addEventListener("click", function () { setSpinLock(false); });
    var lockBtn = $("btnSpinLockNow");
    if (lockBtn) lockBtn.addEventListener("click", function () { setSpinLock(true); });
    var autoBtn = $("btnSpinLockAuto");
    if (autoBtn) autoBtn.addEventListener("click", function () { setSpinLock(null); });
    var fsList = d.freeSquares || [];
    if (!fsList.length) {
      $('freeSquareList').innerHTML = '<p class="muted">No Omega bonus free squares yet. Three Omegas on Slots wins one.</p>';
    } else {
      var fh = '<table class="list"><tr><th>Customer</th><th>Status</th><th>Board / Square</th><th></th></tr>';
      fsList.forEach(function (f) {
        var status = f.status === 'pending'
          ? (f.banked ? 'BANKED — waiting for a board' : 'WAITING — not picked yet')
          : f.status === 'redeemed' ? 'REDEEMED' : 'CANCELLED';
        fh += '<tr><td><b>' + esc(f.displayName) + '</b><br><span class="muted">' + esc(f.email) + '</span></td>' +
          '<td>' + status + '<br><span class="muted">won ' + new Date(f.createdAt).toLocaleDateString() + '</span></td>' +
          '<td>' + (f.boardTitle ? esc(f.boardTitle) + (f.square != null ? ' #' + (f.square + 1) : '') : '—') + '</td>' +
          '<td>' + (f.status !== 'cancelled'
            ? '<button class="btn-red btn-sm" data-cancel-free="' + f.id + '">Cancel</button>' : '') + '</td></tr>';
      });
      $('freeSquareList').innerHTML = fh + '</table>' +
        '<p class="muted">Cancelling a redeemed free square also releases that square. Free squares never count as owed or collected.</p>';
      Array.prototype.forEach.call($('freeSquareList').querySelectorAll('[data-cancel-free]'), function (btn) {
        btn.addEventListener('click', function () {
          if (!window.confirm('Cancel this free square bonus?')) return;
          api('/api/admin/free-squares/cancel', { method: 'POST', body: { creditId: Number(btn.getAttribute('data-cancel-free')) } })
            .then(function () { toast('Free square cancelled.'); loadCollector(); loadBoards(); })
            .catch(function (e) { toast(e.message); });
        });
      });
    }
    if (!d.customers.length) {
      $('collectorList').innerHTML = '<p class="muted">No customers have picked squares yet.</p>';
      return;
    }
    var html = '<table class="list"><tr><th>Customer</th><th>Squares</th><th>Owes</th><th>Paid</th></tr>';
    d.customers.forEach(function (c) {
      html += '<tr><td><b>' + esc(c.displayName) + '</b><br><span class="muted">' + esc(c.email) + '</span></td>' +
        '<td>' + c.squares + '</td><td>' + money(c.owed) + '</td><td>' + money(c.paidTotal) + '</td></tr>';
    });
    $('collectorList').innerHTML = html + '</table>' +
      '<p class="muted">To record a payment, open the board and tap the customer\\'s square.</p>';
  }).catch(function () {});
}

/* Live updates */
var liveStarted = false;
function connectLive() {
  if (liveStarted || !window.EventSource) return;
  liveStarted = true;
  var es = new EventSource('/api/events');
  es.onmessage = function (ev) {
    var d;
    try { d = JSON.parse(ev.data); } catch (e) { return; }
    if (d.type === 'house-notification') {
      if (state.admin && d.notification) {
        var hn = d.notification;
        toast((hn.kind === 'omega_hit' ? 'ΩΩΩ ' : '👋 ') + hn.displayName + ' — ' + hn.detail);
        loadCollector();
      }
    } else if (d.type === 'free-square') {
      toast('ΩΩΩ ' + d.name + ' hit the Omega bonus and won a FREE square!');
      loadBoards();
    } else if (d.type === 'claim') {
      toast(d.free ? 'Ω ' + d.name + ' claimed a FREE square!' : '💸 ' + d.name + ' just purchased a square!');
      loadBoards();
    } else if (d.type === 'unclaim') {
      loadBoards();
    } else if (d.type === 'draw') {
      toast('🎲 Numbers drawn! Check your squares. Slot spins are now locked for the week.');
      loadBoards();
      if (slotState.loaded) loadSlotsStatsOnly();
      if (state.admin) loadCollector();
    } else if (d.type === 'spin-lock') {
      if (slotState.loaded) loadSlotsStatsOnly();
      if (state.admin) loadCollector();
    } else if (d.type === 'score') {
      var w = d.winner;
      if (w && w.forward) {
        toast('🏆 ' + w.label + ' winners: Forward ' + w.forward.name + ' ' + money(w.forward.amount) +
          ' • Backward ' + w.backward.name + ' ' + money(w.backward.amount));
      } else if (w && w.shotgun) {
        toast('🏆 ' + w.label + ' winner: ' + w.shotgun.name + ' wins ' + money(w.shotgun.amount) + '!');
      } else {
        toast('Score posted — check the winners banner.');
      }
      loadBoards();
    } else if (d.type === 'contest') {
      if (!$('pickemCard').classList.contains('hidden')) loadContests('pickem');
      if (!$('parlayCard').classList.contains('hidden')) loadContests('parlay');
      if (state.admin) loadCollector();
    } else if (d.type === 'fantasy') {
      if (!$('fantasyCard').classList.contains('hidden')) loadFantasy();
      if (state.admin) loadCollector();
    } else if (d.type === 'payment-settings') {
      if (state.user) loadPaymentInfo();
      if (state.admin) loadCollector();
    } else if (d.type === 'payment' || d.type === 'board') {
      loadBoards();
      if (state.user) loadPaymentInfo();
      if (state.admin) loadCollector();
    }
  };
  es.onerror = function () { /* browser auto-reconnects */ };
}

/* Events */
$('authToggle').addEventListener('click', function (ev) {
  ev.preventDefault();
  state.authMode = state.authMode === 'signup' ? 'login' : 'signup';
  var signup = state.authMode === 'signup';
  $('authTitle').textContent = signup ? 'Create your account' : 'Sign in';
  $('nameRow').classList.toggle('hidden', !signup);
  $('btnAuth').textContent = signup ? 'Sign Up & Pick Squares' : 'Sign In';
  $('authToggle').textContent = signup ? 'Already have an account? Sign in' : 'New here? Create an account';
  showErr('authErr', '');
});
$('btnAuth').addEventListener('click', function () {
  showErr('authErr', '');
  var path = state.authMode === 'signup' ? '/api/signup' : '/api/login';
  api(path, { method: 'POST', body: {
    email: $('email').value, password: $('password').value, displayName: $('displayName').value
  }}).then(function () {
    $('password').value = '';
    return loadMe();
  }).then(function () { toast('Welcome to Cream City!'); })
    .catch(function (e) { showErr('authErr', e.message); });
});
$('btnLogout').addEventListener('click', function () {
  api('/api/logout', { method: 'POST' }).then(function () {
    state.currentBoardId = null;
    loadMe();
  });
});
$('btnMyPicks').addEventListener('click', loadMyPicks);
$('btnBack').addEventListener('click', function () {
  $('boardCard').classList.add('hidden');
  state.currentBoardId = null;
  loadBoards();
});
$('btnNotifSeen').addEventListener('click', function () {
  api('/api/admin/notifications/seen', { method: 'POST', body: {} })
    .then(function () { loadCollector(); })
    .catch(function (e) { toast(e.message); });
});
$('btnHouse').addEventListener('click', function () {
  $('houseCard').classList.remove('hidden');
  if (state.admin) { loadCollector(); if (!scheduleGames.length) loadGames(); }
  $('houseCard').scrollIntoView({ behavior: 'smooth' });
  if (!state.admin) { try { $('housePass').focus(); } catch (e) {} }
});
$('btnHouseLogin').addEventListener('click', function () {
  showErr('houseErr', '');
  var path = state.adminConfigured ? '/api/admin/login' : '/api/admin/setup';
  api(path, { method: 'POST', body: { passcode: $('housePass').value } })
    .then(function () {
      $('housePass').value = '';
      state.admin = true; state.adminConfigured = true;
      renderWho(); loadBoards(); loadCollector(); connectLive(); loadMe();
      toast('House view open.');
    })
    .catch(function (e) { showErr('houseErr', e.message); });
});
function renderAssociateStatus() {
  var el = $('associateStatus');
  if (el) el.textContent = state.associateConfigured
    ? 'Associate code is ON — your associate can open House View with it.'
    : 'No associate code set yet.';
}
$('btnSaveAssociate').addEventListener('click', function () {
  showErr('associateErr', '');
  api('/api/admin/associate-passcode', { method: 'POST', body: { passcode: $('associatePass').value } })
    .then(function (d) {
      $('associatePass').value = '';
      state.associateConfigured = !!d.associateConfigured;
      renderAssociateStatus();
      toast('Associate code saved — give that code to your associate.');
    })
    .catch(function (e) { showErr('associateErr', e.message); });
});
$('btnClearAssociate').addEventListener('click', function () {
  showErr('associateErr', '');
  api('/api/admin/associate-passcode', { method: 'POST', body: { passcode: '' } })
    .then(function () {
      $('associatePass').value = '';
      state.associateConfigured = false;
      renderAssociateStatus();
      toast('Associate code removed — that code no longer opens House View.');
    })
    .catch(function (e) { showErr('associateErr', e.message); });
});
$('btnSavePaySettings').addEventListener('click', function () {
  api('/api/admin/payment-settings', { method: 'POST', body: {
    method1: $('payMethod1').value, destination1: $('payDest1').value,
    method2: $('payMethod2').value, destination2: $('payDest2').value,
  } }).then(function () {
    toast('Payment instructions saved — customers see the update.');
    loadCollector();
    if (state.user) loadPaymentInfo();
  }).catch(function (e) { toast(e.message); });
});
$('btnHouseLogout').addEventListener('click', function () {
  api('/api/admin/logout', { method: 'POST' }).then(function () {
    state.admin = false; renderWho(); loadBoards();
  });
});
/* Game schedule picker (NFL / NBA / MLB) */
var pickedGame = null;
var scheduleGames = [];
var SCHEDULE_SPORTS = { football: 'nfl', basketball: 'nba', baseball: 'mlb', college_football: 'ncaaf', college_basketball: 'ncaam', college_baseball: 'ncaabaseball' };
function renderGameList() {
  var filter = ($('gameFilter').value || '').toLowerCase();
  var matches = scheduleGames.filter(function (g) {
    return !filter || (g.away + ' ' + g.home).toLowerCase().indexOf(filter) !== -1;
  });
  if (!scheduleGames.length) { $('gameList').innerHTML = ''; return; }
  if (!matches.length) {
    $('gameList').innerHTML = '<p class="muted">No games match that team.</p>';
    return;
  }
  var previous = matches.filter(function (g) { return g.state === 'post'; })
    .sort(function (a, b) { return a.startTime < b.startTime ? 1 : -1; }).slice(0, 20);
  var upcoming = matches.filter(function (g) { return g.state !== 'post'; });
  var prevHtml = '';
  if (previous.length) {
    prevHtml = '<p class="muted" style="margin-top:10px"><b>Previous scores</b></p>' + previous.map(function (g) {
      return '<div class="boardlink"><div class="t">' + esc(g.away) + ' ' + esc(g.awayScore == null ? '' : g.awayScore) +
        ' at ' + esc(g.home) + ' ' + esc(g.homeScore == null ? '' : g.homeScore) + '</div>' +
        '<div class="muted">Final • ' + esc(fmtCT(g.startTime)) + (g.label ? ' • ' + esc(g.label) : '') + '</div></div>';
    }).join('') + '<p class="muted" style="margin-top:10px"><b>Upcoming games — tap one to pick it</b></p>';
  }
  var shown = upcoming.slice(0, 100);
  $('gameList').innerHTML = prevHtml + shown.map(function (g, i) {
    return '<button type="button" class="boardlink" data-game="' + scheduleGames.indexOf(g) + '">' +
      '<div class="t">' + esc(g.away) + ' at ' + esc(g.home) + '</div>' +
      '<div class="muted">🕐 ' + esc(fmtCT(g.startTime)) +
      (g.label ? ' • ' + esc(g.label) : '') +
      (g.venue ? ' • ' + esc(g.venue) : '') + '</div></button>';
  }).join('') + (matches.length > shown.length
    ? '<p class="muted">Showing first ' + shown.length + ' of ' + upcoming.length + ' upcoming games — filter by team to narrow it down.</p>' : '');
  Array.prototype.forEach.call($('gameList').querySelectorAll('[data-game]'), function (el) {
    el.addEventListener('click', function () {
      var g = scheduleGames[Number(el.getAttribute('data-game'))];
      pickedGame = g;
      $('newTitle').value = g.away + ' at ' + g.home;
      $('newTeamTop').value = g.home;
      $('newTeamSide').value = g.away;
      $('pickedGameNote').textContent = '✅ Picked: ' + g.away + ' at ' + g.home + ' — ' + fmtCT(g.startTime) +
        (g.label ? ' (' + g.label + ')' : '') + '. Home team goes across the top, away team down the side.';
      toast('Game picked — board filled in.');
    });
  });
}
function updatePickerVisibility() {
  var has = !!SCHEDULE_SPORTS[$('newSport').value];
  $('gamePicker').style.display = has ? '' : 'none';
  if (!has) { pickedGame = null; $('pickedGameNote').textContent = ''; }
}
$('newSport').addEventListener('change', function () {
  pickedGame = null;
  scheduleGames = [];
  $('gameList').innerHTML = '';
  $('pickedGameNote').textContent = '';
  updatePickerVisibility();
  loadGames();
});
$('gameFilter').addEventListener('input', renderGameList);
function loadGames() {
  var sport = SCHEDULE_SPORTS[$('newSport').value];
  if (!sport) {
    $('gameList').innerHTML = '<p class="muted">No schedule list for this sport — type the teams in below.</p>';
    return;
  }
  $('btnLoadGames').textContent = 'Loading games…';
  $('gameList').innerHTML = '<p class="muted">Loading games… give it a few seconds.</p>';
  api('/api/schedule?sport=' + sport).then(function (d) {
    scheduleGames = d.games || [];
    if (!scheduleGames.length) {
      $('gameList').innerHTML = '<p class="muted">' + esc(d.error ||
        (sport === 'mlb'
          ? 'No baseball games posted yet — the schedule posts closer to spring training. You can still create the board manually below.'
          : 'No upcoming games found. You can still create the board manually below.')) + '</p>';
      return;
    }
    renderGameList();
  }).catch(function (e) {
    $('gameList').innerHTML = '<p class="muted">' + esc(e.message) + ' Tap Load Upcoming Games to try again, or create the board manually below.</p>';
  }).then(function () {
    $('btnLoadGames').textContent = '📅 Load Upcoming Games';
  });
}
$('btnLoadGames').addEventListener('click', loadGames);
updatePickerVisibility();

$('newPricePreset').addEventListener('change', function () {
  $('newPriceCustom').style.display = this.value === 'custom' ? '' : 'none';
});
$('btnCreateBoard').addEventListener('click', function () {
  var price = $('newPricePreset').value === 'custom'
    ? Number($('newPriceCustom').value) : Number($('newPricePreset').value);
  if (!price || price < 5) { toast('Lowest square is $5.'); return; }
  api('/api/admin/boards', { method: 'POST', body: {
    type: $('newType').value, sport: $('newSport').value, title: $('newTitle').value,
    price: price,
    teamTop: $('newTeamTop').value, teamSide: $('newTeamSide').value,
    gameTime: pickedGame ? pickedGame.startTime : null,
    gameLabel: pickedGame ? pickedGame.label : null
  }}).then(function (d) {
    toast('Board created.');
    $('newTitle').value = ''; $('newTeamTop').value = ''; $('newTeamSide').value = '';
    pickedGame = null; $('pickedGameNote').textContent = '';
    loadBoards().then(function () { openBoard(d.board.id); });
    loadCollector();
  }).catch(function (e) { toast(e.message); });
});
$('btnDraw').addEventListener('click', function () {
  if (!state.currentBoardId) return;
  api('/api/admin/boards/' + state.currentBoardId + '/draw', { method: 'POST', body: {} })
    .then(function (d) { renderBoard(d.board); toast('Numbers drawn!'); })
    .catch(function (e) {
      if (e.data && e.data.needsConfirm && window.confirm(e.message)) {
        api('/api/admin/boards/' + state.currentBoardId + '/draw', { method: 'POST', body: { force: true } })
          .then(function (d) { renderBoard(d.board); toast('Numbers drawn!'); })
          .catch(function (e2) { showErr('boardErr', e2.message); });
      } else { showErr('boardErr', e.message); }
    });
});
$('btnScore').addEventListener('click', function () {
  if (!state.currentBoardId) return;
  api('/api/admin/boards/' + state.currentBoardId + '/score', { method: 'POST', body: {
    period: Number($('scorePeriod').value),
    scoreTop: Number($('scoreTop').value),
    scoreSide: Number($('scoreSide').value)
  }}).then(function (d) {
    renderBoard(d.board);
    toast('Score posted — winners announced to everyone watching.');
  }).catch(function (e) { showErr('boardErr', e.message); });
});
$('btnCloseBoard').addEventListener('click', function () {
  var b = state.boards.filter(function (x) { return x.id === state.currentBoardId; })[0];
  var action = b && b.status === 'open' ? 'close' : 'reopen';
  api('/api/admin/boards/' + state.currentBoardId + '/' + action, { method: 'POST', body: {} })
    .then(function () { loadBoards(); })
    .catch(function (e) { showErr('boardErr', e.message); });
});
$('btnDeleteBoard').addEventListener('click', function () {
  if (!window.confirm('Delete this board and all its picks? This cannot be undone.')) return;
  api('/api/admin/boards/' + state.currentBoardId + '/delete', { method: 'POST', body: {} })
    .then(function () {
      $('boardCard').classList.add('hidden');
      state.currentBoardId = null;
      loadBoards(); loadCollector();
    })
    .catch(function (e) { showErr('boardErr', e.message); });
});


/* ================= Contests: Pick'em / Parlay / Fantasy ================= */
var contestState = { pickem: [], parlay: [], fantasy: [], open: {} };

function showTab(tab) {
  Array.prototype.forEach.call(document.querySelectorAll('#tabRow [data-tab]'), function (b) {
    b.className = (b.getAttribute('data-tab') === tab ? 'btn-green' : 'btn-ghost') + ' btn-sm';
  });
  $('boardsCard').classList.toggle('hidden', tab !== 'squares' || !state.user);
  if (tab !== 'squares') $('boardCard').classList.add('hidden');
  $('pickemCard').classList.toggle('hidden', tab !== 'pickem');
  $('parlayCard').classList.toggle('hidden', tab !== 'parlay');
  $('fantasyCard').classList.toggle('hidden', tab !== 'fantasy');
  $('slotsCard').classList.toggle('hidden', tab !== 'slots');
  if (tab === 'pickem') loadContests('pickem');
  if (tab === 'parlay') loadContests('parlay');
  if (tab === 'fantasy') loadFantasy();
  if (tab === 'slots') loadSlots();
}
Array.prototype.forEach.call(document.querySelectorAll('#tabRow [data-tab]'), function (b) {
  b.addEventListener('click', function () { showTab(b.getAttribute('data-tab')); });
});

function spreadText(g) {
  if (g.spread == null) return 'No line posted';
  if (g.spread === 0) return 'Pick\\'em (even)';
  var fav = g.spread < 0 ? g.home : g.away;
  return fav + ' ' + (-Math.abs(g.spread)) + ' • ' +
    (g.spread < 0 ? g.away : g.home) + ' +' + Math.abs(g.spread);
}

function loadContests(kind) {
  return api('/api/' + kind).then(function (d) {
    contestState[kind] = d.contests;
    var listEl = $(kind + 'List');
    if (!d.contests.length) {
      listEl.innerHTML = '<p class="muted">No ' + (kind === 'pickem' ? 'pick\\'em tickets' : 'parlay contests') +
        ' yet. The house creates them in House View.</p>';
      $(kind + 'Detail').innerHTML = '';
      return;
    }
    listEl.innerHTML = d.contests.map(function (c) {
      return '<button class="boardlink" data-contest="' + kind + ':' + c.id + '">' +
        '<div class="t">' + esc(c.title) + '</div>' +
        '<div class="muted">' + money(c.entryFee) + ' entry • ' + money(c.pot) + ' pot • ' +
        c.entries + ' entered' + (kind === 'parlay' ? ' • pick ' + c.picksRequired + ' vs the spread' : '') +
        (c.locked ? ' • 🔒 LOCKED' : ' • locks ' + esc(fmtCT(c.lockTime))) +
        (c.allFinal ? ' • FINAL' : '') + '</div></button>';
    }).join('');
    Array.prototype.forEach.call(listEl.querySelectorAll('[data-contest]'), function (el) {
      el.addEventListener('click', function () {
        var id = Number(el.getAttribute('data-contest').split(':')[1]);
        contestState.open[kind] = id;
        renderContest(kind, contestState[kind].filter(function (c) { return c.id === id; })[0]);
      });
    });
    var openId = contestState.open[kind];
    var cur = d.contests.filter(function (c) { return c.id === openId; })[0] || d.contests[0];
    contestState.open[kind] = cur.id;
    renderContest(kind, cur);
  }).catch(function (e) { toast(e.message); });
}

function renderContest(kind, c) {
  if (!c) return;
  var mine = c.standings.filter(function (s) { return s.mine; })[0];
  var myPicks = {};
  if (mine) mine.picks.forEach(function (p) { myPicks[p.gameId] = p.pick; });
  var html = '<h3>' + esc(c.title) + '</h3>' +
    '<p class="muted">' + money(c.entryFee) + ' entry • <b>' + money(c.pot) + ' pot</b> • ' +
    c.entries + ' entered • ' +
    (c.locked ? '🔒 Picks locked' : 'Picks lock ' + esc(fmtCT(c.lockTime))) +
    (mine ? ' • Your ticket is in' + (mine.paid ? ' (PAID)' : ' — ' + payLine(c.entryFee)) : '') +
    '</p>';
  if (c.allFinal && c.standings.some(function (s) { return s.winner; })) {
    html += '<div class="winners" style="display:block"><h3>🏆 Winner takes all</h3>' +
      c.standings.filter(function (s) { return s.winner; }).map(function (s) {
        return '<div class="w"><b>' + esc(s.name) + '</b> wins <b>' + money(s.share) + '</b></div>';
      }).join('') + '</div>';
  }
  html += '<div id="' + kind + 'Games">';
  c.games.forEach(function (g) {
    var pick = myPicks[g.id];
    html += '<div style="border:1.5px solid #cfe3d4;border-radius:12px;padding:10px;margin:8px 0">' +
      '<div class="muted">🕐 ' + esc(fmtCT(g.startTime)) +
      (kind === 'parlay' ? ' • ' + esc(spreadText(g)) +
        (g.spreadSource ? ' <span>(' + esc(g.spreadSource) + ')</span>' : '') : '') +
      (g.final ? ' • <b>FINAL: ' + esc(g.away) + ' ' + g.awayScore + ', ' + esc(g.home) + ' ' + g.homeScore + '</b>' : '') +
      '</div><div class="row" style="margin-top:6px">' +
      ['away', 'home'].map(function (side) {
        var team = side === 'away' ? g.away : g.home;
        var line = '';
        if (kind === 'parlay' && g.spread != null) {
          var s = side === 'home' ? g.spread : -g.spread;
          line = ' (' + (s > 0 ? '+' + s : s) + ')';
        }
        var sel = pick === side;
        return '<button type="button" class="' + (sel ? 'btn-green' : 'btn-ghost') + ' btn-sm" ' +
          'data-pick="' + kind + ':' + c.id + ':' + g.id + ':' + side + '"' +
          (c.locked ? ' disabled' : '') + '>' + esc(team) + line + '</button>';
      }).join('') + '</div>';
    if (state.admin) {
      html += '<div class="row" style="margin-top:6px">' +
        '<input type="number" inputmode="numeric" placeholder="' + esc(g.away) + ' final" id="fs-' + kind + '-' + g.id + '-a" value="' + (g.awayScore == null ? '' : g.awayScore) + '">' +
        '<input type="number" inputmode="numeric" placeholder="' + esc(g.home) + ' final" id="fs-' + kind + '-' + g.id + '-h" value="' + (g.homeScore == null ? '' : g.homeScore) + '">' +
        '<button type="button" class="btn-ghost btn-sm" data-score="' + kind + ':' + c.id + ':' + g.id + '">Post Final</button></div>';
      if (kind === 'parlay') {
        html += '<div class="row" style="margin-top:6px">' +
          '<input type="number" step="0.5" inputmode="decimal" placeholder="Home spread (e.g. -3.5)" id="sp-' + g.id + '" value="' + (g.spread == null ? '' : g.spread) + '">' +
          '<button type="button" class="btn-ghost btn-sm" data-spread="' + c.id + ':' + g.id + '">Set House Line</button></div>';
      }
    }
    html += '</div>';
  });
  html += '</div>';
  if (!c.locked) {
    if (kind === 'pickem') {
      html += '<label>Monday-night total points tiebreaker (last game)</label>' +
        '<input id="pickemTb" type="number" min="0" max="200" inputmode="numeric" value="' +
        (mine && mine.tiebreaker != null ? mine.tiebreaker : '') + '" placeholder="e.g. 47">';
    }
    html += '<button class="btn-gold" id="btnEnter-' + kind + '">' +
      (mine ? 'Update My Ticket' : 'Enter Ticket — ' + money(c.entryFee)) + '</button>' +
      '<p class="muted" style="margin-top:6px">' +
      (kind === 'pickem'
        ? 'Pick every game. You can change picks until the first kickoff.'
        : 'Tap exactly ' + c.picksRequired + ' teams against the spread. You can change picks until your earliest picked game kicks off.') +
      ' ' + esc(payLine(c.entryFee)) + ' The house marks you paid.</p>';
  }
  if (c.standings.length) {
    html += '<h3>Standings</h3><table class="list"><tr><th>Player</th><th>' +
      (kind === 'pickem' ? 'Correct' : 'Covers') + '</th>' +
      (kind === 'pickem' ? '<th>Tiebreaker</th>' : '<th>Push/Loss</th>') +
      (state.admin ? '<th>Paid</th>' : '') + '</tr>';
    c.standings.forEach(function (s) {
      html += '<tr><td><b>' + esc(s.name) + '</b>' + (s.mine ? ' (you)' : '') +
        (s.winner ? ' 🏆 ' + money(s.share) : '') + (s.perfect ? ' ⭐ perfect' : '') + '</td><td>' +
        (kind === 'pickem' ? s.correct : s.covers) + '</td><td>' +
        (kind === 'pickem'
          ? (s.tiebreaker == null ? '—' : s.tiebreaker +
             (s.tiebreakerDiff != null ? ' (off by ' + s.tiebreakerDiff + ')' : ''))
          : s.pushes + ' / ' + s.losses) + '</td>' +
        (state.admin
          ? '<td><button type="button" class="btn-ghost btn-sm" data-pay="' + kind + ':' + c.id + ':' + s.entryId + ':' + (s.paid ? '0' : '1') + '">' +
            (s.paid ? 'PAID' + (s.payMethod ? ' • ' + esc(s.payMethod) : '') : 'Mark Paid') + '</button></td>'
          : '') + '</tr>';
    });
    html += '</table>';
  }
  if (state.admin) {
    html += '<div class="row" style="margin-top:12px">' +
      '<button type="button" class="btn-green btn-sm" data-pull="' + kind + ':' + c.id + '">⬇ Pull Finals from ESPN</button>' +
      '<button type="button" class="btn-ghost btn-sm" data-lock="' + kind + ':' + c.id + '">' +
      (c.status === 'open' ? 'Lock Contest' : 'Reopen Contest') + '</button>' +
      '<button type="button" class="btn-red btn-sm" data-delcontest="' + kind + ':' + c.id + '">Delete</button></div>';
  }
  $(kind + 'Detail').innerHTML = html;

  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-pick]'), function (el) {
    el.addEventListener('click', function () {
      var parts = el.getAttribute('data-pick').split(':');
      var gameId = Number(parts[2]), side = parts[3];
      var cur = contestState[kind].filter(function (x) { return x.id === c.id; })[0];
      var my = cur.standings.filter(function (s) { return s.mine; })[0];
      if (!my) {
        my = { mine: true, name: state.user ? state.user.displayName : 'You', picks: [],
               correct: 0, covers: 0, pushes: 0, losses: 0, tiebreaker: null };
        cur.standings.push(my);
      }
      var existing = my.picks.filter(function (p) { return p.gameId === gameId; })[0];
      if (existing && existing.pick === side) {
        my.picks = my.picks.filter(function (p) { return p.gameId !== gameId; });
      } else if (existing) {
        existing.pick = side;
      } else {
        my.picks.push({ gameId: gameId, pick: side, result: null });
      }
      var tb = $('pickemTb') ? $('pickemTb').value : null;
      renderContest(kind, cur);
      if (tb != null && $('pickemTb')) $('pickemTb').value = tb;
    });
  });
  var enterBtn = $('btnEnter-' + kind);
  if (enterBtn) enterBtn.addEventListener('click', function () {
    var cur = contestState[kind].filter(function (x) { return x.id === c.id; })[0];
    var my = cur.standings.filter(function (s) { return s.mine; })[0];
    var picks = my ? my.picks.map(function (p) { return { gameId: p.gameId, pick: p.pick }; }) : [];
    var body = { picks: picks };
    if (kind === 'pickem') body.tiebreaker = Number($('pickemTb').value);
    api('/api/' + kind + '/' + c.id + '/enter', { method: 'POST', body: body })
      .then(function () {
        toast('Ticket in! ' + payLine(c.entryFee)); loadPaymentInfo();
        loadContests(kind); if (state.admin) loadCollector();
      })
      .catch(function (e) { toast(e.message); });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-score]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-score').split(':');
      api('/api/admin/' + kind + '/' + p[1] + '/score', { method: 'POST', body: {
        gameId: Number(p[2]),
        awayScore: Number($('fs-' + kind + '-' + p[2] + '-a').value),
        homeScore: Number($('fs-' + kind + '-' + p[2] + '-h').value)
      }}).then(function () { toast('Final posted.'); loadContests(kind); })
        .catch(function (e) { toast(e.message); });
    });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-spread]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-spread').split(':');
      api('/api/admin/parlay/' + p[0] + '/spread', { method: 'POST', body: {
        gameId: Number(p[1]), spread: Number($('sp-' + p[1]).value)
      }}).then(function () { toast('House line set.'); loadContests('parlay'); })
        .catch(function (e) { toast(e.message); });
    });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-pay]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-pay').split(':');
      var paid = p[3] === '1';
      var method = '';
      if (paid) {
        method = window.prompt('Payment method (Cash App, Zelle, or other electronic):', 'Cash App');
        if (!method) return;
      }
      api('/api/admin/' + kind + '/' + p[1] + '/payment', { method: 'POST', body: {
        entryId: Number(p[2]), paid: paid, method: method
      }}).then(function () { loadContests(kind); loadCollector(); })
        .catch(function (e) { toast(e.message); });
    });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-pull]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-pull').split(':');
      api('/api/admin/' + kind + '/' + p[1] + '/pull-finals', { method: 'POST', body: {} })
        .then(function (d) { toast(d.updated + ' final score(s) pulled from ESPN.'); loadContests(kind); })
        .catch(function (e) { toast(e.message); });
    });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-lock]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-lock').split(':');
      var action = c.status === 'open' ? 'lock' : 'reopen';
      api('/api/admin/' + kind + '/' + p[1] + '/' + action, { method: 'POST', body: {} })
        .then(function () { loadContests(kind); })
        .catch(function (e) { toast(e.message); });
    });
  });
  Array.prototype.forEach.call($(kind + 'Detail').querySelectorAll('[data-delcontest]'), function (el) {
    el.addEventListener('click', function () {
      if (!window.confirm('Delete this contest and all tickets?')) return;
      var p = el.getAttribute('data-delcontest').split(':');
      api('/api/admin/' + kind + '/' + p[1] + '/delete', { method: 'POST', body: {} })
        .then(function () { contestState.open[kind] = null; loadContests(kind); loadCollector(); })
        .catch(function (e) { toast(e.message); });
    });
  });
}

/* ---------- Fantasy UI ---------- */
function loadFantasy() {
  return api('/api/fantasy').then(function (d) {
    contestState.fantasy = d.leagues;
    if (!d.leagues.length) {
      $('fantasyList').innerHTML = '<p class="muted">No fantasy league yet. The house creates one in House View.</p>';
      $('fantasyDetail').innerHTML = '';
      return;
    }
    $('fantasyList').innerHTML = d.leagues.map(function (l) {
      return '<button class="boardlink" data-league="' + l.id + '">' +
        '<div class="t">' + esc(l.name) + '</div>' +
        '<div class="muted">' + money(l.entryFee) + ' entry • ' + money(l.pot) + ' pot • ' +
        l.teams.length + '/' + l.teamCount + ' teams • ' + esc(l.status) +
        (l.draftNote ? ' • ' + esc(l.draftNote) : '') + '</div></button>';
    }).join('');
    Array.prototype.forEach.call($('fantasyList').querySelectorAll('[data-league]'), function (el) {
      el.addEventListener('click', function () {
        contestState.open.fantasy = Number(el.getAttribute('data-league'));
        renderFantasy(contestState.fantasy.filter(function (l) {
          return l.id === contestState.open.fantasy;
        })[0]);
      });
    });
    var cur = d.leagues.filter(function (l) { return l.id === contestState.open.fantasy; })[0] || d.leagues[0];
    contestState.open.fantasy = cur.id;
    renderFantasy(cur);
  }).catch(function (e) { toast(e.message); });
}

function renderFantasy(l) {
  if (!l) return;
  var html = '<h3>' + esc(l.name) + '</h3>' +
    '<p class="muted">' + money(l.entryFee) + ' entry • <b>' + money(l.pot) + ' pot</b> • ' +
    l.teams.length + '/' + l.teamCount + ' teams • Status: <b>' + esc(l.status) + '</b>' +
    (l.draftNote ? '<br>📅 ' + esc(l.draftNote) : '') + '</p>';
  if (l.status === 'joining' && !l.myTeamId) {
    html += '<label>Your team name</label><input id="ffTeamName" placeholder="e.g. Cream City Kings">' +
      '<button class="btn-gold" id="btnJoinLeague">Join League — ' + money(l.entryFee) + '</button>';
  }
  if (state.admin && l.status === 'joining') {
    html += '<button class="btn-green" id="btnStartDraft" style="width:100%;margin-top:10px">🎲 Start Snake Draft (random order)</button>' +
      '<p class="muted">Needs at least 4 teams. Draft order is randomized; picks snake back and forth for ' + l.rounds + ' rounds.</p>';
  }
  if (l.status === 'drafting') {
    html += '<div class="winners" style="display:block"><h3>🎲 Draft — Round ' + l.draft.round +
      ', Pick ' + l.draft.pickNo + ' of ' + l.draft.totalPicks + '</h3>' +
      '<div class="w">On the clock: <b>' + esc(l.draft.onClockName || '') + '</b>' +
      (l.draft.onClockTeamId === l.myTeamId ? ' — that\\'s YOU, pick below!' : '') + '</div></div>';
    var iPick = l.draft.onClockTeamId === l.myTeamId || state.admin;
    if (iPick) {
      html += '<div class="row"><input id="ffSearch" placeholder="Search players…">' +
        '<select id="ffPos"><option value="">All positions</option>' +
        ['QB', 'RB', 'WR', 'TE', 'K', 'DST'].map(function (p) {
          return '<option>' + p + '</option>';
        }).join('') + '</select></div><div id="ffPlayers" style="max-height:320px;overflow-y:auto;margin-top:8px"></div>';
    }
    if (l.draft.recentPicks.length) {
      html += '<h3>Recent picks</h3>' + l.draft.recentPicks.map(function (p) {
        return '<p class="muted">#' + p.pickNo + ' ' + esc(p.teamName) + ' — <b>' +
          esc(p.playerName) + '</b> (' + esc(p.position) + ', ' + esc(p.team) + ')</p>';
      }).join('');
    }
  }
  html += '<h3>Teams</h3>';
  if (!l.teams.length) html += '<p class="muted">No teams yet — be the first to join.</p>';
  l.teams.forEach(function (t) {
    html += '<div style="border:1.5px solid #cfe3d4;border-radius:12px;padding:10px;margin:8px 0">' +
      '<b>' + esc(t.teamName) + '</b> <span class="muted">(' + esc(t.owner) + ')' +
      (t.draftSlot ? ' • draft slot ' + t.draftSlot : '') +
      (t.mine ? ' • your team' : '') +
      (t.paid != null ? (t.paid ? ' • PAID' : ' • owes ' + money(l.entryFee)) : '') + '</span>';
    if (t.roster.length) {
      html += '<div class="muted" style="margin-top:4px">' + t.roster.map(function (p) {
        return esc(p.position) + ' ' + esc(p.name) + ' (' + esc(p.team) + ')';
      }).join(' • ') + '</div>';
    }
    if (state.admin) {
      html += '<button type="button" class="btn-ghost btn-sm" data-ffpay="' + t.id + ':' + (t.paid ? '0' : '1') +
        '" style="margin-top:6px">' + (t.paid ? 'PAID' + (t.payMethod ? ' • ' + esc(t.payMethod) : '') : 'Mark Paid') + '</button>';
    }
    html += '</div>';
  });
  if (l.myTeamId && l.status !== 'joining') {
    var myTeam = l.teams.filter(function (t) { return t.id === l.myTeamId; })[0];
    html += '<h3>Set my lineup</h3><div class="row"><div><label>Week</label>' +
      '<input id="ffWeek" type="number" min="1" max="20" value="1" inputmode="numeric"></div></div>';
    l.slots.forEach(function (slot) {
      var eligible = myTeam.roster.filter(function (p) {
        return slot === 'FLEX' ? ['RB', 'WR', 'TE'].indexOf(p.position) !== -1
          : slot.indexOf('RB') === 0 ? p.position === 'RB'
          : slot.indexOf('WR') === 0 ? p.position === 'WR'
          : p.position === slot;
      });
      html += '<label>' + slot + '</label><select id="ffSlot-' + slot + '">' +
        '<option value="">— empty —</option>' + eligible.map(function (p) {
          return '<option value="' + esc(p.key) + '">' + esc(p.name) + ' (' +
            esc(p.position) + ', ' + esc(p.team) + ')</option>';
        }).join('') + '</select>';
    });
    html += '<button class="btn-gold" id="btnSaveLineup">Save Lineup</button>';
  }
  if (l.matchups.length) {
    var teamName = {};
    l.teams.forEach(function (t) { teamName[t.id] = t.teamName; });
    html += '<h3>Standings</h3><table class="list"><tr><th>Team</th><th>W-L-T</th><th>Points For</th></tr>' +
      l.standings.map(function (s) {
        return '<tr><td><b>' + esc(teamName[s.teamId] || '') + '</b></td><td>' +
          s.wins + '-' + s.losses + '-' + s.ties + '</td><td>' + s.pointsFor + '</td></tr>';
      }).join('') + '</table>';
    html += '<h3>Matchups</h3>' + l.matchups.map(function (m) {
      return '<p class="muted"><b>Week ' + m.week + ':</b> ' + m.games.map(function (g) {
        return esc(teamName[g.homeTeamId] || '') +
          (g.homePoints != null ? ' ' + g.homePoints : '') + ' vs ' +
          esc(teamName[g.awayTeamId] || '') +
          (g.awayPoints != null ? ' ' + g.awayPoints : '');
      }).join(' • ') + '</p>';
    }).join('');
  }
  if (state.admin) {
    html += '<h3>House: enter weekly team points</h3>' +
      '<p class="muted">Points come from the house\\'s scoring source; standings and matchups compute automatically.</p>' +
      '<div class="row"><select id="ffScoreTeam">' + l.teams.map(function (t) {
        return '<option value="' + t.id + '">' + esc(t.teamName) + '</option>';
      }).join('') + '</select>' +
      '<input id="ffScoreWeek" type="number" min="1" max="20" value="1" inputmode="numeric" placeholder="Week">' +
      '<input id="ffScorePoints" type="number" step="0.01" inputmode="decimal" placeholder="Points"></div>' +
      '<button class="btn-gold" id="btnFfScore">Post Points</button>' +
      '<h3>House: add a player to the pool</h3>' +
      '<div class="row"><input id="ffAddName" placeholder="Player name">' +
      '<select id="ffAddPos">' + ['QB', 'RB', 'WR', 'TE', 'K', 'DST'].map(function (p) {
        return '<option>' + p + '</option>';
      }).join('') + '</select>' +
      '<input id="ffAddTeam" placeholder="NFL team (e.g. KC)"></div>' +
      '<button class="btn-ghost btn-sm" id="btnFfAddPlayer" style="margin-top:8px">Add Player</button>' +
      '<div style="margin-top:12px"><button class="btn-red btn-sm" id="btnFfDelete">Delete League</button></div>';
  }
  $('fantasyDetail').innerHTML = html;

  var joinBtn = $('btnJoinLeague');
  if (joinBtn) joinBtn.addEventListener('click', function () {
    api('/api/fantasy/' + l.id + '/join', { method: 'POST', body: { teamName: $('ffTeamName').value } })
      .then(function () {
        toast('You\\'re in! ' + payLine(l.entryFee)); loadPaymentInfo();
        loadFantasy(); if (state.admin) loadCollector();
      })
      .catch(function (e) { toast(e.message); });
  });
  var startBtn = $('btnStartDraft');
  if (startBtn) startBtn.addEventListener('click', function () {
    if (!window.confirm('Start the draft now? Team joining closes.')) return;
    api('/api/admin/fantasy/' + l.id + '/start-draft', { method: 'POST', body: {} })
      .then(function () { toast('Draft started!'); loadFantasy(); })
      .catch(function (e) { toast(e.message); });
  });
  function loadPlayers() {
    var q = encodeURIComponent($('ffSearch').value || '');
    var pos = encodeURIComponent($('ffPos').value || '');
    api('/api/fantasy/players?leagueId=' + l.id + '&q=' + q + '&pos=' + pos).then(function (d) {
      $('ffPlayers').innerHTML = '<p class="muted">' + esc(d.source) + ' • ' + d.total + ' players in pool</p>' +
        (d.players.length ? d.players.map(function (p) {
          return '<button type="button" class="boardlink" data-draft="' + esc(p.key) + '">' +
            '<div class="t">' + esc(p.name) + '</div><div class="muted">' +
            esc(p.position) + ' • ' + esc(p.team) + ' — tap to draft</div></button>';
        }).join('') : '<p class="muted">No available players match.</p>');
      Array.prototype.forEach.call($('ffPlayers').querySelectorAll('[data-draft]'), function (el) {
        el.addEventListener('click', function () {
          api('/api/fantasy/' + l.id + '/draft-pick', { method: 'POST',
            body: { playerKey: el.getAttribute('data-draft') } })
            .then(function () { toast('Pick in!'); loadFantasy(); })
            .catch(function (e) { toast(e.message); });
        });
      });
    }).catch(function (e) { toast(e.message); });
  }
  if ($('ffSearch')) {
    $('ffSearch').addEventListener('input', loadPlayers);
    $('ffPos').addEventListener('change', loadPlayers);
    loadPlayers();
  }
  var lineupBtn = $('btnSaveLineup');
  if (lineupBtn) lineupBtn.addEventListener('click', function () {
    var lineup = {};
    l.slots.forEach(function (slot) { lineup[slot] = $('ffSlot-' + slot).value; });
    api('/api/fantasy/' + l.id + '/lineup', { method: 'POST',
      body: { week: Number($('ffWeek').value), lineup: lineup } })
      .then(function (d) { toast('Lineup saved for week ' + d.week + ' (' + d.starters + ' starters).'); })
      .catch(function (e) { toast(e.message); });
  });
  Array.prototype.forEach.call($('fantasyDetail').querySelectorAll('[data-ffpay]'), function (el) {
    el.addEventListener('click', function () {
      var p = el.getAttribute('data-ffpay').split(':');
      var paid = p[1] === '1';
      var method = '';
      if (paid) {
        method = window.prompt('Payment method (Cash App, Zelle, or other electronic):', 'Cash App');
        if (!method) return;
      }
      api('/api/admin/fantasy/' + l.id + '/payment', { method: 'POST',
        body: { teamId: Number(p[0]), paid: paid, method: method } })
        .then(function () { loadFantasy(); loadCollector(); })
        .catch(function (e) { toast(e.message); });
    });
  });
  var scoreBtn = $('btnFfScore');
  if (scoreBtn) scoreBtn.addEventListener('click', function () {
    api('/api/admin/fantasy/' + l.id + '/score', { method: 'POST', body: {
      teamId: Number($('ffScoreTeam').value),
      week: Number($('ffScoreWeek').value),
      points: Number($('ffScorePoints').value)
    }}).then(function () { toast('Points posted.'); loadFantasy(); })
      .catch(function (e) { toast(e.message); });
  });
  var addBtn = $('btnFfAddPlayer');
  if (addBtn) addBtn.addEventListener('click', function () {
    api('/api/admin/fantasy/' + l.id + '/add-player', { method: 'POST', body: {
      name: $('ffAddName').value, position: $('ffAddPos').value, team: $('ffAddTeam').value
    }}).then(function () { toast('Player added to the pool.'); loadFantasy(); })
      .catch(function (e) { toast(e.message); });
  });
  var delBtn = $('btnFfDelete');
  if (delBtn) delBtn.addEventListener('click', function () {
    if (!window.confirm('Delete this league, teams, and draft?')) return;
    api('/api/admin/fantasy/' + l.id + '/delete', { method: 'POST', body: {} })
      .then(function () { contestState.open.fantasy = null; loadFantasy(); loadCollector(); })
      .catch(function (e) { toast(e.message); });
  });
}

/* House create-contest buttons */
$('btnCreatePickem').addEventListener('click', function () {
  api('/api/admin/pickem', { method: 'POST', body: {
    week: Number($('pkWeek').value) || null, entryFee: Number($('pkFee').value) || 10
  }}).then(function (d) {
    toast('Pick\\'em created: ' + d.contest.title);
    showTab('pickem'); loadCollector();
  }).catch(function (e) { toast(e.message); });
});
$('btnCreateParlay').addEventListener('click', function () {
  api('/api/admin/parlay', { method: 'POST', body: {
    week: Number($('plWeek').value) || null, entryFee: Number($('plFee').value) || 10,
    picksRequired: Number($('plPicks').value) || 3
  }}).then(function (d) {
    toast('Parlay contest created: ' + d.contest.title);
    showTab('parlay'); loadCollector();
  }).catch(function (e) { toast(e.message); });
});
$('btnCreateFantasy').addEventListener('click', function () {
  api('/api/admin/fantasy', { method: 'POST', body: {
    name: $('ffName').value, teamCount: Number($('ffTeams').value) || 8,
    entryFee: Number($('ffFee').value) || 25, draftNote: $('ffNote').value
  }}).then(function (d) {
    toast('Fantasy league created: ' + d.league.name);
    showTab('fantasy'); loadCollector();
  }).catch(function (e) { toast(e.message); });
});



/* ================= Slots (play money only) ================= */
var slotState = { balance: null, bet: 10, spinning: false, loaded: false, locked: false, spinsLeft: null };
var SLOT_FACES = ["7", "Ω", "💎", "BAR", "🔔", "🍀", "🍋", "🍒"];

function slotCredits(n) { return Number(n).toLocaleString("en-US"); }
function slotSetBalance(n) {
  slotState.balance = n;
  $("slotBalance").textContent = slotCredits(n);
  $("btnRefill").classList.toggle("hidden", !(n < 5));
}
function slotRenderBets(bets) {
  var el = $("slotBets");
  el.innerHTML = bets.map(function (b) {
    return "<button class='slot-bet" + (b === slotState.bet ? " sel" : "") +
      "' data-bet='" + b + "'>" + b + "</button>";
  }).join("");
  Array.prototype.forEach.call(el.querySelectorAll("[data-bet]"), function (btn) {
    btn.addEventListener("click", function () {
      if (slotState.spinning) return;
      slotState.bet = Number(btn.getAttribute("data-bet"));
      slotRenderBets(bets);
    });
  });
}
function slotRenderFreeStatus(fs) {
  var el = $("slotFreeStatus");
  if (!fs || !fs.pending) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  el.innerHTML = fs.banked
    ? "Ω FREE square banked! No board is open right now — it is ready when the next board opens. Go to Squares to use it."
    : "Ω You have a FREE square credit waiting! Go to the Squares tab, open a board, tap Use my FREE square, then pick your square.";
}
function slotUpdateSpinButton() {
  if (slotState.spinning) { $("btnSpin").disabled = true; return; }
  $("btnSpin").disabled = slotState.locked ||
    (slotState.spinsLeft !== null && slotState.spinsLeft <= 0);
}
function slotRenderLock(lock) {
  var el = $("slotLock");
  slotState.locked = !!(lock && lock.locked);
  if (!slotState.locked) {
    el.classList.add("hidden");
    el.innerHTML = "";
  } else {
    el.classList.remove("hidden");
    el.innerHTML = "🔒 Spins are locked — numbers are pulled for this week. " +
      "No more spins until Monday, when 6 fresh spins open up.";
    if (!slotState.spinning) {
      $("slotMsg").textContent = "Spins locked — numbers are pulled. See you Monday!";
    }
  }
  slotUpdateSpinButton();
}
function slotRenderWeekly(w, quiet) {
  var el = $("slotWeekly");
  if (!w) { el.textContent = ""; return; }
  var left = (typeof w.spinsRemaining === "number")
    ? w.spinsRemaining : Math.max(0, w.spinLimit - w.spinsThisWeek);
  slotState.spinsLeft = left;
  el.textContent = "Spins left this week: " + left + " of " + w.spinLimit +
    " (resets Monday)";
  slotUpdateSpinButton();
  if (left <= 0 && !quiet && !slotState.locked) {
    $("slotMsg").textContent = "That is all 6 spins for this week. Come back Monday for 6 more!";
  }
}
function slotRenderPaytable(d) {
  var rows = d.paytable.map(function (r) {
    var note = r.key === "omega" ? " + FREE SQUARE" : "";
    return "<tr><td>" + r.label + " " + r.label + " " + r.label + note + "</td><td>" +
      slotCredits(r.triple) + "x bet</td></tr>";
  }).join("");
  rows += d.pairPayouts.map(function (r) {
    return "<tr><td>" + r.label + "</td><td>" + r.multiplier + "x bet</td></tr>";
  }).join("");
  $("slotPaytable").innerHTML = rows;
}
function slotRenderStats(st) {
  if (!st) return;
  $("slotStats").textContent = "Spins: " + slotCredits(st.totalSpins) +
    " • Biggest win: " + slotCredits(st.biggestWin) + " credits" +
    " • Total won: " + slotCredits(st.totalWon) + " credits";
}
function loadSlots() {
  api("/api/slots").then(function (d) {
    slotState.loaded = true;
    if (d.bets.indexOf(slotState.bet) === -1) slotState.bet = d.bets[0];
    slotRenderBets(d.bets);
    slotRenderPaytable(d);
    slotRenderStats(d.stats);
    slotRenderFreeStatus(d.freeSquare);
    slotSetBalance(d.balance);
    slotRenderWeekly(d.weekly);
    slotRenderLock(d.spinLock);
    if (d.canRefill && !slotState.locked) $("slotMsg").textContent = "You are broke — grab the free refill below!";
  }).catch(function (e) { toast(e.message); });
}
function slotTone(freq, ms, delay) {
  try {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!slotState.audio) slotState.audio = new AC();
    var ctx = slotState.audio;
    if (ctx.state === "suspended") ctx.resume();
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = freq;
    gain.gain.value = 0.08;
    osc.connect(gain); gain.connect(ctx.destination);
    var t = ctx.currentTime + (delay || 0);
    osc.start(t); osc.stop(t + ms / 1000);
  } catch (e) { /* sound is optional */ }
}
function slotSpin() {
  if (slotState.spinning) return;
  if (slotState.locked) {
    $("slotMsg").textContent = "Spins are locked — numbers are pulled for this week. Spins reopen Monday.";
    return;
  }
  if (slotState.balance !== null && slotState.balance < slotState.bet) {
    $("slotMsg").textContent = slotState.balance < 5
      ? "You are broke — grab the free refill below!"
      : "Not enough credits for that bet. Pick a smaller bet.";
    return;
  }
  slotState.spinning = true;
  $("btnSpin").disabled = true;
  $("slotMsg").textContent = "Spinning...";
  var reels = [$("reel0"), $("reel1"), $("reel2")];
  reels.forEach(function (r) { r.classList.remove("win"); r.classList.add("spinning"); });
  var timers = reels.map(function (r) {
    return setInterval(function () {
      r.textContent = SLOT_FACES[Math.floor(Math.random() * SLOT_FACES.length)];
    }, 70);
  });
  slotTone(440, 90, 0);
  api("/api/slots/spin", { method: "POST", body: { bet: slotState.bet } })
    .then(function (d) {
      reels.forEach(function (r, i) {
        setTimeout(function () {
          clearInterval(timers[i]);
          r.classList.remove("spinning");
          r.textContent = d.labels[i];
          slotTone(520 + i * 140, 110, 0);
          if (i === 2) {
            slotState.spinning = false;
            $("btnSpin").disabled = false;
            slotSetBalance(d.balance);
            slotRenderFreeStatus(d.freeSquareStatus);
            if (d.omegaBonus && d.freeSquare) {
              reels.forEach(function (x) { x.classList.add("win"); });
              $("slotMsg").textContent = d.freeSquare.message +
                " Plus " + slotCredits(d.win) + " play credits!";
              slotTone(784, 160, 0.05); slotTone(988, 160, 0.2); slotTone(1319, 260, 0.35);
              toast(d.freeSquare.awarded
                ? "ΩΩΩ FREE SQUARE WON!"
                : "ΩΩΩ Omega bonus — credits paid");
              loadBoards();
            } else if (d.win > 0) {
              reels.forEach(function (x) { x.classList.add("win"); });
              $("slotMsg").textContent = d.label + " You won " + slotCredits(d.win) + " play credits!";
              slotTone(784, 160, 0.05); slotTone(988, 160, 0.2); slotTone(1319, 260, 0.35);
              toast("🎰 " + d.label + " +" + slotCredits(d.win) + " play credits");
            } else if (d.canRefill) {
              $("slotMsg").textContent = "Broke! Grab the free refill below.";
            } else {
              $("slotMsg").textContent = "No win that time. Spin again!";
            }
            slotRenderWeekly(d.weekly, true);
            slotRenderLock(d.spinLock);
            loadSlotsStatsOnly();
          }
        }, 650 + i * 420);
      });
    })
    .catch(function (e) {
      timers.forEach(function (t) { clearInterval(t); });
      reels.forEach(function (r) { r.classList.remove("spinning"); });
      slotState.spinning = false;
      $("btnSpin").disabled = false;
      $("slotMsg").textContent = e.message;
      if (e.data && typeof e.data.balance === "number") slotSetBalance(e.data.balance);
      if (e.data && e.data.weekly) slotRenderWeekly(e.data.weekly);
      if (e.data && e.data.spinLock) slotRenderLock(e.data.spinLock);
      slotUpdateSpinButton();
    });
}
function loadSlotsStatsOnly() {
  api("/api/slots").then(function (d) {
    slotRenderStats(d.stats);
    slotRenderFreeStatus(d.freeSquare);
    slotRenderWeekly(d.weekly, true);
    slotRenderLock(d.spinLock);
  }).catch(function () {});
}
$("btnSpin").addEventListener("click", slotSpin);
$("btnRefill").addEventListener("click", function () {
  api("/api/slots/refill", { method: "POST", body: {} })
    .then(function (d) {
      slotSetBalance(d.balance);
      $("slotMsg").textContent = "Fresh 1,000 play credits. Good luck!";
      toast("🎰 1,000 free play credits added");
      loadSlotsStatsOnly();
    })
    .catch(function (e) { toast(e.message); });
});

loadMe();
</script>
</body>
</html>`;

/* ---------------- Server ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      res.end(HTML);
      return;
    }
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error.' });
  }
});

// Warm the schedule cache so the first Load Games tap is fast.
setTimeout(() => {
  ['nfl', 'ncaaf', 'nba', 'ncaam'].forEach(sport => {
    getSchedule(sport).catch(() => {});
  });
}, 1000);

server.listen(PORT, () => {
  console.log('Cream City listening on port ' + PORT + ' (db: ' + DB_PATH + ')');
});
