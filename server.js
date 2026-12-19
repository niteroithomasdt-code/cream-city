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
const scheduleStatus = {}; // sport -> { ok, count, error, at }
const scheduleInFlight = new Map();
const SCHEDULE_TTL = 30 * 60 * 1000;

async function fetchJson(url) {
  let lastErr = null;
  const urls = [url];
  if (url.indexOf('site.api.espn.com') !== -1) {
    urls.push(url.replace('site.api.espn.com', 'site.web.api.espn.com'));
  }
  for (let attempt = 0; attempt < urls.length; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch(urls[attempt], {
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
    const odds = (comp.odds || [])[0] || null;
    out.push({
      id: String(e.id),
      spread: odds && typeof odds.spread === 'number' ? odds.spread : null,
      overUnder: odds && typeof odds.overUnder === 'number' ? odds.overUnder : null,
      oddsDetails: odds && odds.details ? odds.details : null,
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
  if (scheduleInFlight.has(sport)) return scheduleInFlight.get(sport);
  const work = (async () => {
  try {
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
  scheduleStatus[sport] = { ok: true, count: games.length, at: new Date().toISOString() };
  return { games, cached: false };
  } catch (e) {
    scheduleStatus[sport] = { ok: false, error: String(e && e.message || e), at: new Date().toISOString() };
    throw e;
  } finally {
    scheduleInFlight.delete(sport);
  }
  })();
  scheduleInFlight.set(sport, work);
  return work;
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

  if (parts[1] === 'schedule-status' && method === 'GET') {
    return sendJson(res, 200, { status: scheduleStatus });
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
  <img class="logo" alt="Cream City" src="data:image/jpeg;base64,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MYwHu5nY79c577LJUdeud+Gmvd/9malTWLGn7Lcvd+cFl7J4dOFeiqdtTPYqWo8lvM6qvM3mt2BBcQ8hgGDk7Y77YX01B4guHGjaZ9PSXGKukYXYpLPCHt5txu4YYNxjr3B6KjF3vt0v85nu1yrLhMTnnq53SnOAM/ET2AH0XHr1h5L+dale15Tf725+xX1vKKe1CCXjzLLas8X11qvMh0xZIKGM5Damvd50nfcMbhoPTqXdO6wRqfW+otZzCS/3mtuPKctZPJmNh6fCwYaOnYLgEV7aaXaWf9imk+3d/F8ymuL64uf7s2+7p8AiIrA1AiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAJkoiAggO+8AfmMoAG/dAHyGFKIBk+p/NMn1P5oigEEB33gD890DWtOWtAPqBhSikDJ9UREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAf/2Q==">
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
      renderWho(); loadBoards(); loadCollector(); connectLive(); loadMe(); loadGames();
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
      (g.spread != null ? ' • Spread: ' + esc(spreadText(g)) : '') +
      (g.overUnder != null ? ' • O/U ' + g.overUnder : '') +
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
      ' • ' + esc(spreadText(g)) +
        (g.spreadSource ? ' <span>(' + esc(g.spreadSource) + ')</span>' : '') +
      (g.final ? ' • <b>FINAL: ' + esc(g.away) + ' ' + g.awayScore + ', ' + esc(g.home) + ' ' + g.homeScore + '</b>' : '') +
      '</div><div class="row" style="margin-top:6px">' +
      ['away', 'home'].map(function (side) {
        var team = side === 'away' ? g.away : g.home;
        var line = '';
        if (g.spread != null) {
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
      html += '<div class="row" style="margin-top:6px">' +
        '<input type="number" step="0.5" inputmode="decimal" placeholder="Home spread (e.g. -3.5)" id="sp-' + g.id + '" value="' + (g.spread == null ? '' : g.spread) + '">' +
        '<button type="button" class="btn-ghost btn-sm" data-spread="' + c.id + ':' + g.id + '">Set House Line</button></div>';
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
        ? 'Pick every game winner — point spreads are shown on each game. You can change picks until the first kickoff.'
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
      api('/api/admin/' + kind + '/' + p[0] + '/spread', { method: 'POST', body: {
        gameId: Number(p[1]), spread: Number($('sp-' + p[1]).value)
      }}).then(function () { toast('House line set.'); loadContests(kind); })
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
