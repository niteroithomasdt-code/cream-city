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
 */
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'cream-city.db');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_DAYS = 30;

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
`);

/* Migration-safe additions (existing databases on the volume). */
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(boards)').all().map(c => c.name);
  if (!cols.includes('game_time')) db.exec('ALTER TABLE boards ADD COLUMN game_time TEXT');
  if (!cols.includes('game_label')) db.exec('ALTER TABLE boards ADD COLUMN game_label TEXT');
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
function checkAdminPasscode(passcode) {
  if (process.env.ADMIN_PASSCODE) {
    const a = Buffer.from(String(passcode));
    const b = Buffer.from(process.env.ADMIN_PASSCODE);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const row = db.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").get();
  return row ? verifyPassword(String(passcode), row.value) : false;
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
      const [fPay, bPay] = MAIN_PAYOUTS[s.period] || [0, 0];
      entry.forward = { square: fSquare, name: winnerName(fSquare), amount: fPay, digitTop: topDigit, digitSide: sideDigit };
      entry.backward = { square: bSquare, name: winnerName(bSquare), amount: bPay, digitTop: sideDigit, digitSide: topDigit };
      entry.sameSquare = fSquare === bSquare;
    } else if (drawn && board.type === 'shotgun') {
      const nums = JSON.parse(board.numbers);
      const digit = (Math.abs(s.score_top) + Math.abs(s.score_side)) % 10;
      const square = nums.indexOf(digit);
      entry.shotgun = { square, name: winnerName(square), amount: SHOTGUN_PAYOUTS[s.period] || 0, digit };
    }
    winners.push(entry);
  }
  return winners;
}

function boardDetail(board, viewer) {
  const claims = db.prepare(
    `SELECT c.id, c.square, c.user_id, c.paid, c.pay_method, u.display_name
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
    payouts: board.type === 'main' ? MAIN_PAYOUTS : SHOTGUN_PAYOUTS,
    pot: board.type === 'main' ? 2475 : 450,
    sold: claims.length,
    totalSquares: squareCount(board),
    // Community visibility: everyone signed in sees WHO holds each taken
    // square (display name). Emails and payment details stay private:
    // paid/method only for the owner or the house.
    claims: claims.map(c => ({
      square: c.square,
      name: c.display_name,
      mine: !!(viewer && viewer.user && viewer.user.id === c.user_id),
      paid: (admin || (viewer && viewer.user && viewer.user.id === c.user_id)) ? !!c.paid : undefined,
      payMethod: admin ? c.pay_method : undefined,
      claimId: admin ? c.id : undefined,
    })),
    winners: computeWinners(board),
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

/* ---------------- Game schedules (NFL / NBA / MLB) ----------------
 * Live from free public APIs, cached 30 minutes server-side.
 * ESPN's scoreboard date-range query is unreliable (400s), so NFL is
 * fetched week by week and NBA day by day. MLB uses the Stats API.
 * Any failure returns an empty list + error note; manual board
 * creation always still works. */
const scheduleCache = new Map(); // sport -> { at, games }
const SCHEDULE_TTL = 30 * 60 * 1000;

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'CreamCity/1.0', 'Accept': 'application/json' },
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}

function espnGames(data, sport, label) {
  const out = [];
  for (const e of (data && data.events) || []) {
    const comp = (e.competitions || [])[0] || {};
    const teams = {};
    for (const c of comp.competitors || []) {
      teams[c.homeAway] = c.team && c.team.displayName;
    }
    if (!teams.away || !teams.home) continue;
    const state = e.status && e.status.type && e.status.type.state;
    if (state === 'post') continue; // finished
    out.push({
      id: String(e.id),
      sport,
      away: teams.away,
      home: teams.home,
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
  const current = await fetchJson(base);
  const seasonType = (current.season && current.season.type) || 2;
  const currentWeek = (current.week && current.week.number) || 1;
  const jobs = [];
  if (seasonType <= 2) {
    for (let w = Math.max(1, currentWeek); w <= 18; w++) {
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
  for (let i = 0; i < 45; i++) {
    const d = new Date(Date.now() + i * 86400000);
    days.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  const games = [];
  const seen = new Set();
  for (let i = 0; i < days.length; i += 6) {
    const batch = days.slice(i, i + 6).map(day =>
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
      if (/final|game over|completed|cancelled|postponed/i.test(state)) continue;
      games.push({
        id: String(g.gamePk),
        sport: 'mlb',
        away: g.teams.away.team.name,
        home: g.teams.home.team.name,
        startTime: new Date(g.gameDate).toISOString(),
        venue: (g.venue && g.venue.name) || null,
        label: typeLabels[g.gameType] || null,
        status: state || null,
      });
    }
  }
  return games;
}

async function getSchedule(sport) {
  const hit = scheduleCache.get(sport);
  if (hit && Date.now() - hit.at < SCHEDULE_TTL) return { games: hit.games, cached: true };
  const fetchers = { nfl: fetchNflSchedule, nba: fetchNbaSchedule, mlb: fetchMlbSchedule };
  const cutoff = Date.now() - 3 * 3600000; // keep today's games that just started
  const games = (await fetchers[sport]())
    .filter(g => new Date(g.startTime).getTime() >= cutoff)
    .sort((a, b) => a.startTime < b.startTime ? -1 : 1);
  scheduleCache.set(sport, { at: Date.now(), games });
  return { games, cached: false };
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
    });
  }

  /* ---- My picks / balance ---- */
  if (parts[1] === 'my' && method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
    const rows = db.prepare(
      `SELECT c.id AS claim_id, c.square, c.paid, c.pay_method,
              b.id AS board_id, b.title, b.type, b.price, b.sport
       FROM claims c JOIN boards b ON b.id = c.board_id
       WHERE c.user_id = ? ORDER BY b.id, c.square`).all(user.id);
    const owed = rows.filter(r => !r.paid).reduce((s, r) => s + r.price, 0);
    const paidTotal = rows.filter(r => r.paid).reduce((s, r) => s + r.price, 0);
    return sendJson(res, 200, { picks: rows, owed, paidTotal });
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
      db.prepare('INSERT INTO claims (board_id, square, user_id, created_at) VALUES (?, ?, ?, ?)')
        .run(boardId, square, user.id, Date.now());
      broadcast({ type: 'claim', boardId, square, name: user.display_name });
      return sendJson(res, 201, { ok: true, board: boardDetail(board, { user, admin }) });
    }

    if (parts[3] === 'unclaim' && method === 'POST') {
      if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
      const square = parseInt(body.square, 10);
      const claim = db.prepare('SELECT * FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
      if (!claim) return sendJson(res, 404, { error: 'That square is not claimed.' });
      if (claim.user_id !== user.id) return sendJson(res, 403, { error: 'You can only remove your own picks.' });
      if (claim.paid) return sendJson(res, 409, { error: 'That square is already paid — ask the house to release it.' });
      db.prepare('DELETE FROM claims WHERE id = ?').run(claim.id);
      broadcast({ type: 'unclaim', boardId, square });
      return sendJson(res, 200, { ok: true, board: boardDetail(board, { user, admin }) });
    }
  }

  /* ---- Game schedule picker (NFL / NBA / MLB) ---- */
  if (parts[1] === 'schedule' && method === 'GET') {
    if (!user && !admin) return sendJson(res, 401, { error: 'Sign in first.' });
    const sport = String(url.searchParams.get('sport') || '').toLowerCase();
    if (!['nfl', 'nba', 'mlb'].includes(sport)) {
      return sendJson(res, 400, { error: 'Pick a sport: nfl, nba, or mlb.' });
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

    if (parts[2] === 'boards' && parts.length === 3 && method === 'POST') {
      const type = body.type === 'shotgun' ? 'shotgun' : 'main';
      const sport = SPORTS[body.sport] ? body.sport : 'football';
      const title = cleanText(body.title, 80) ||
        (type === 'main' ? 'Main Board — $25 Squares' : 'Shotgun Board — $50 Squares');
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
             type === 'main' ? MAIN_PRICE : SHOTGUN_PRICE, houseSquare, gameTime, gameLabel, Date.now());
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
          db.prepare('UPDATE boards SET numbers_top = ?, numbers_side = ? WHERE id = ?')
            .run(JSON.stringify(shuffleDigits()), JSON.stringify(shuffleDigits()), boardId);
        } else {
          db.prepare('UPDATE boards SET numbers = ? WHERE id = ?')
            .run(JSON.stringify(shuffleDigits()), boardId);
        }
        broadcast({ type: 'draw', boardId });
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
        db.prepare('DELETE FROM claims WHERE id = ?').run(claim.id);
        broadcast({ type: 'unclaim', boardId, square });
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'payment' && method === 'POST') {
        const square = parseInt(body.square, 10);
        const claim = db.prepare('SELECT * FROM claims WHERE board_id = ? AND square = ?').get(boardId, square);
        if (!claim) return sendJson(res, 404, { error: 'That square is not claimed.' });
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

    if (parts[2] === 'collector' && method === 'GET') {
      const rows = db.prepare(
        `SELECT u.id AS user_id, u.email, u.display_name,
                c.board_id, b.title AS board_title, b.price,
                c.square, c.paid, c.pay_method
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
        if (r.paid) { c.paidTotal += r.price; collected += r.price; }
        else { c.owed += r.price; outstanding += r.price; }
        c.claims.push({
          boardId: r.board_id, boardTitle: r.board_title, square: r.square,
          price: r.price, paid: !!r.paid, payMethod: r.pay_method,
        });
      }
      const boards = db.prepare('SELECT * FROM boards ORDER BY id DESC').all().map(b => {
        const agg = db.prepare(
          `SELECT COUNT(*) AS sold,
                  COALESCE(SUM(CASE WHEN paid = 1 THEN 1 ELSE 0 END), 0) AS paid_count
           FROM claims WHERE board_id = ?`).get(b.id);
        return {
          id: b.id, title: b.title, type: b.type, price: b.price, status: b.status,
          sold: agg.sold, sellable: squareCount(b) - 1,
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
      return sendJson(res, 200, {
        customers: Object.values(customers), boards, collected, outstanding, signedUp,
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
          background: radial-gradient(ellipse at 50% -20%, #1d7a45 0%, #0b3d24 65%); }
  .hero h1 { font-size: clamp(40px, 11vw, 76px); letter-spacing: 2px; line-height: 1;
             color: #ffd94d; text-shadow: 0 3px 0 #8a6d00, 0 6px 18px rgba(0,0,0,.55);
             font-weight: 900; }
  .hero .tag { margin-top: 8px; font-size: clamp(14px, 4vw, 19px); color: #eafff1; }
  .hero .man { font-size: clamp(52px, 15vw, 92px); line-height: 1.15; }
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
  @media (max-width: 640px) {
    td.sq { width: 40px; height: 44px; font-size: 10px; }
    table.board th { width: 40px; font-size: 14px; }
    .sg { width: 62px; }
  }
</style>
</head>
<body>
<div class="hero" id="hero">
  <div class="man">🙌🏾💸</div>
  <h1>CREAM CITY</h1>
  <div class="tag">Sports squares for the whole community — pick your square, watch it live, get paid.</div>
  <div class="chips">
    <span class="chip">$25 Main Board • $2,475 Pot</span>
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
      <span><span class="sw" style="background:#ffe1e1"></span>Winner</span>
    </div>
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
      <h3>Create a board</h3>
      <label>Board type</label>
      <select id="newType">
        <option value="main">Main board — 100 squares, $25</option>
        <option value="shotgun">Shotgun board — 10 squares, $50</option>
      </select>
      <label>Sport</label>
      <select id="newSport">
        <option value="football">Football</option>
        <option value="basketball">Basketball</option>
        <option value="baseball">Baseball</option>
        <option value="boxing">Boxing</option>
        <option value="golf">Golf</option>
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

      <h3 style="margin-top:22px">Signed-up customers</h3>
      <div id="signedUpList"></div>

      <h3 style="margin-top:22px">Payment collector</h3>
      <div id="collectorSummary"></div>
      <div id="collectorList"></div>
      <button class="btn-ghost btn-sm" id="btnHouseLogout" style="margin-top:14px">Lock House View</button>
    </div>
  </div>
</div>

<div id="toast"></div>

<script>
var state = { user: null, admin: false, adminConfigured: true, boards: [], currentBoardId: null, authMode: 'signup' };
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
    $('btnMyPicks').classList.remove('hidden');
    $('btnLogout').classList.remove('hidden');
    $('liveNote').classList.remove('hidden');
  } else {
    $('whoami').innerHTML = '<b>Welcome to Cream City</b>' +
      '<div class="muted">Sign up to pick squares and watch the board live.</div>';
    $('authCard').classList.remove('hidden');
    $('boardsCard').classList.add('hidden');
    $('boardCard').classList.add('hidden');
    $('myCard').classList.add('hidden');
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
    renderWho();
    if (state.user || state.admin) { loadBoards(); connectLive(); }
    if (state.admin) loadCollector();
  });
}

function loadBoards() {
  return api('/api/boards').then(function (d) {
    state.boards = d.boards;
    var html = '';
    d.boards.forEach(function (b) {
      var open = (b.totalSquares - 1) - b.sold;
      html += '<button class="boardlink" data-board="' + b.id + '">' +
        '<div class="t">' + esc(b.title) + '</div>' +
        '<div class="muted">' + esc(b.sportLabel) +
        (b.teamTop || b.teamSide ? ' • ' + esc(b.teamTop) + ' vs ' + esc(b.teamSide) : '') +
        (b.gameTime ? ' • 🕐 ' + esc(fmtCT(b.gameTime)) : '') +
        ' • ' + money(b.price) + '/square • ' + money(b.pot) + ' pot</div>' +
        '<div class="muted">' + b.sold + ' purchased • ' + open + ' open • 1 house square' +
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
  var open = (b.totalSquares - 1) - b.sold;
  $('boardMeta').textContent = b.sportLabel +
    (b.teamTop || b.teamSide ? ' • ' + b.teamTop + ' (top) vs ' + b.teamSide + ' (side)' : '') +
    (b.gameTime ? ' • 🕐 ' + fmtCT(b.gameTime) + (b.gameLabel ? ' (' + b.gameLabel + ')' : '') : '') +
    ' • ' + money(b.price) + ' a square • ' + money(b.pot) + ' pot • ' +
    b.sold + ' purchased, ' + open + ' open' + (b.status !== 'open' ? ' • CLOSED' : '');
  renderWinners(b);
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
      var cls = 'cell' + (i === b.houseSquare ? ' house' : claim ? (claim.mine ? ' mine' : ' taken') : ' open') +
        (wins[i] ? ' winner' : '');
      var label = i === b.houseSquare ? 'HOUSE' : claim ? esc(claim.name) : 'OPEN';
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
  var cls = 'sq ' + (sq === b.houseSquare ? 'house' : claim ? (claim.mine ? 'mine' : 'taken') : 'open') +
    (isWinner ? ' winner' : '');
  var label = sq === b.houseSquare ? 'HOUSE' : claim ? esc(claim.name) : '';
  return '<' + tag + ' class="' + cls + '" data-sq="' + sq + '">' + label + '</' + tag + '>';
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
    if (window.confirm('Remove your pick from this square?')) {
      api('/api/boards/' + b.id + '/unclaim', { method: 'POST', body: { square: sq } })
        .then(function (d) { renderBoard(d.board); loadBoards(); })
        .catch(function (e) { showErr('boardErr', e.message); });
    }
    return;
  }
  if (claim) { toast('That square is already purchased by ' + claim.name + '.'); return; }
  if (window.confirm('Buy this square for ' + money(b.price) + '?')) {
    api('/api/boards/' + b.id + '/claim', { method: 'POST', body: { square: sq } })
      .then(function (d) {
        renderBoard(d.board); loadBoards();
        toast('Square is yours! Pay the house ' + money(b.price) + ' to lock it in.');
      })
      .catch(function (e) { showErr('boardErr', e.message); loadBoards(); });
  }
}

function loadMyPicks() {
  api('/api/my').then(function (d) {
    $('myCard').classList.remove('hidden');
    $('mySummary').innerHTML = '<p><b>You owe: ' + money(d.owed) + '</b> • Paid so far: ' + money(d.paidTotal) + '</p>';
    if (!d.picks.length) { $('myList').innerHTML = '<p class="muted">No squares yet — pick one from a board above.</p>'; return; }
    var html = '<table class="list"><tr><th>Board</th><th>Square</th><th>Price</th><th>Status</th></tr>';
    d.picks.forEach(function (p) {
      html += '<tr><td>' + esc(p.title) + '</td><td>#' + (p.square + 1) + '</td><td>' + money(p.price) + '</td><td>' +
        (p.paid ? '<span class="pill paid">PAID</span>' : '<span class="pill owes">OWES</span>') + '</td></tr>';
    });
    $('myList').innerHTML = html + '</table>';
    $('myCard').scrollIntoView({ behavior: 'smooth' });
  }).catch(function (e) { toast(e.message); });
}

function loadCollector() {
  if (!state.admin) return;
  api('/api/admin/collector').then(function (d) {
    $('collectorSummary').innerHTML =
      '<p><b>Collected: ' + money(d.collected) + '</b> • Still outstanding: <b>' + money(d.outstanding) + '</b></p>' +
      d.boards.map(function (b) {
        return '<p class="muted">' + esc(b.title) + ': ' + b.sold + '/' + b.sellable + ' sold • collected ' +
          money(b.collected) + ' • outstanding ' + money(b.outstanding) + '</p>';
      }).join('');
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
    if (d.type === 'claim') {
      toast('💸 ' + d.name + ' just purchased a square!');
      loadBoards();
    } else if (d.type === 'unclaim') {
      loadBoards();
    } else if (d.type === 'draw') {
      toast('🎲 Numbers drawn! Check your squares.');
      loadBoards();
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
    } else if (d.type === 'payment' || d.type === 'board') {
      loadBoards();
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
$('btnHouse').addEventListener('click', function () {
  $('houseCard').classList.toggle('hidden');
  if (state.admin) loadCollector();
  $('houseCard').scrollIntoView({ behavior: 'smooth' });
});
$('btnHouseLogin').addEventListener('click', function () {
  showErr('houseErr', '');
  var path = state.adminConfigured ? '/api/admin/login' : '/api/admin/setup';
  api(path, { method: 'POST', body: { passcode: $('housePass').value } })
    .then(function () {
      $('housePass').value = '';
      state.admin = true; state.adminConfigured = true;
      renderWho(); loadBoards(); loadCollector(); connectLive();
      toast('House view open.');
    })
    .catch(function (e) { showErr('houseErr', e.message); });
});
$('btnHouseLogout').addEventListener('click', function () {
  api('/api/admin/logout', { method: 'POST' }).then(function () {
    state.admin = false; renderWho(); loadBoards();
  });
});
/* Game schedule picker (NFL / NBA / MLB) */
var pickedGame = null;
var scheduleGames = [];
var SCHEDULE_SPORTS = { football: 'nfl', basketball: 'nba', baseball: 'mlb' };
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
  var shown = matches.slice(0, 100);
  $('gameList').innerHTML = shown.map(function (g, i) {
    return '<button type="button" class="boardlink" data-game="' + scheduleGames.indexOf(g) + '">' +
      '<div class="t">' + esc(g.away) + ' at ' + esc(g.home) + '</div>' +
      '<div class="muted">🕐 ' + esc(fmtCT(g.startTime)) +
      (g.label ? ' • ' + esc(g.label) : '') +
      (g.venue ? ' • ' + esc(g.venue) : '') + '</div></button>';
  }).join('') + (matches.length > shown.length
    ? '<p class="muted">Showing first ' + shown.length + ' of ' + matches.length + ' games — filter by team to narrow it down.</p>' : '');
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
});
$('gameFilter').addEventListener('input', renderGameList);
$('btnLoadGames').addEventListener('click', function () {
  var sport = SCHEDULE_SPORTS[$('newSport').value];
  if (!sport) return;
  $('gameList').innerHTML = '<p class="muted">Loading games…</p>';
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
    $('gameList').innerHTML = '<p class="muted">' + esc(e.message) + ' You can still create the board manually below.</p>';
  });
});
updatePickerVisibility();

$('btnCreateBoard').addEventListener('click', function () {
  api('/api/admin/boards', { method: 'POST', body: {
    type: $('newType').value, sport: $('newSport').value, title: $('newTitle').value,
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

server.listen(PORT, () => {
  console.log('Cream City listening on port ' + PORT + ' (db: ' + DB_PATH + ')');
});
