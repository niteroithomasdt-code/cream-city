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
  <img class="logo" alt="Cream City" src="data:image/jpeg;base64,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AFPt3/Ty/wD8if8AJz4TH/8AB9t/6eX/APkT/lVr/hL3L7mfm8+qPNzBA3yAtLi1oyXkfxYC9KIuD3CDShM0umtN0wn9wGve14djfDfauIz8t19mxcHdKf68yLRNAXfqvbRtpsnO/Ltny/JP+TQl+1Rk/wA7smEqaj60kjzXp4ZKkD2ULpsnlBa0uyfLbuu3W3hJr28mRtHou+yGPHN/qT4wM9PjA8lft/G/hdp4MpodS2uKN+X8tBC57AehJ9kwgH57rq1y8WehKZrTTw3mvdzYLWUoZgftZe4Z/wAVP6vqFX9m0ftz9l8zVKta0/Xqr3lb7J4R+JlyeW1dFbbVHzhpkq6xr3AftBsfNkD6FZQ074IqWMxSaj1dPPs0vgt1MIwT95vtHknHkeUH0X1u3jHqXEi06ThYOVwD62rLjn7pwxo28xn6rHN88S3EW9CRsd2gtsTznkt9M1haMYwHu5nY79c577LJUdeueOzTXs/+TPJPV7Gn6rcvzvwWXsnh04V6Kp21U9ipaj2LeZ1VeZvajYEFxDyGDY5O2O+2F9NQeIHhxo2mfT0lxirpGF2KSzwh7ebcbuGGDcY69weioxd77dL/ADme7XKsuExOeerndKc4Az7xPYAfRcetsPJftWpXteU30/3n6Hgq+UM+FCCXjvLLas8X11qvaQ6YskFDGchtTXu9tJ33DG4aD06l3TusEan1vqLWcwkv95rbjynLWTyZjYenusGGjp2C4BFe2ml2ln+xTSfXi/e95TXF9cXP7s2+7l7giIrA8gREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEyURAQQHfEAfmMoAG/CAPkMKUQDJ8z+KZPmfxRFAIIDviAPz3QNa05a0A+YGFKKQMnzREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREB//9k=">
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
