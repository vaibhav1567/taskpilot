import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const dataPath = path.join(process.cwd(), 'data', 'users.json');
const attempts = new Map();
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE = 'tp_session';
const localSessionSecret = crypto.randomBytes(32).toString('hex');
let users = [];

export async function initAuth() {
  await fs.mkdir(path.dirname(dataPath), { recursive: true, mode: 0o700 });
  try { users = JSON.parse(await fs.readFile(dataPath, 'utf8')); if (!Array.isArray(users)) throw new Error('Invalid users file'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; users = []; }
}
async function saveUsers() {
  const tmp = dataPath + '.' + crypto.randomUUID() + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(users, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(tmp, dataPath);
}
const emailOf = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
const validPassword = password => typeof password === 'string' && password.length >= 12 && Buffer.byteLength(password) <= 256;
async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = await scrypt(password, salt, 64);
  return { salt, hash: hash.toString('hex') };
}
async function checkPassword(password, user) {
  const candidate = await scrypt(password, user.salt, 64);
  const stored = Buffer.from(user.hash, 'hex');
  return stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate);
}
function getCookies(req) {
  const cookies = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return cookies;
}
function sessionSigningKey() {
  const secret = process.env.SESSION_SECRET || process.env.CALENDAR_ENCRYPTION_KEY || localSessionSecret;
  return crypto.createHash('sha256').update(`TaskPilot session signing\0${secret}`).digest();
}
function signedSession(user) {
  const payload = Buffer.from(JSON.stringify({ userId: user.id, sessionVersion: user.sessionVersion || 0, expires: Date.now() + SESSION_MS, nonce: crypto.randomBytes(12).toString('hex') })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSigningKey()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function readSession(token) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', sessionSigningKey()).update(payload).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof session.userId !== 'string' || !Number.isFinite(session.expires) || session.expires < Date.now()) return null;
    return session;
  } catch { return null; }
}
// Google OAuth returns to this app through a top-level cross-site GET. Lax
// sends the session cookie on that navigation; Strict drops it and makes the
// callback look like an expired authorization.
function cookieOptions(req) { return `HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${req.secure ? '; Secure' : ''}`; }
function setSession(req, res, user) {
  res.setHeader('Set-Cookie', `${COOKIE}=${signedSession(user)}; ${cookieOptions(req)}`);
}
export function currentUser(req) {
  const session = readSession(getCookies(req)[COOKIE]);
  if (!session) return null;
  const user = users.find(user => user.id === session.userId) || null;
  return user && (user.sessionVersion || 0) === (session.sessionVersion || 0) ? user : null;
}
export function requireAuth(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please log in.' });
  req.user = user; next();
}
function rateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = attempts.get(key) || { count: 0, until: now + 15 * 60_000 };
  if (now > entry.until) { entry.count = 0; entry.until = now + 15 * 60_000; }
  entry.count++;
  attempts.set(key, entry);
  if (entry.count > 20) return res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
  next();
}
export function sameOrigin(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return res.status(403).json({ error: 'Invalid request origin.' });
  try { if (new URL(origin).host !== host) return res.status(403).json({ error: 'Invalid request origin.' }); }
  catch { return res.status(403).json({ error: 'Invalid request origin.' }); }
  next();
}
export function mountAuth(app) {
  app.get('/api/auth/me', (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not logged in.' });
    res.json({ user: { id: user.id, email: user.email } });
  });
  app.post('/api/auth/signup', rateLimit, async (req, res) => {
    const email = emailOf(req.body?.email), password = req.body?.password;
    if (!validEmail(email) || !validPassword(password)) return res.status(400).json({ error: 'Enter a valid email and a password of at least 12 characters (max 256 bytes).' });
    if (users.some(user => user.email === email)) return res.status(409).json({ error: 'This email is already registered.' });
    try {
      const { salt, hash } = await hashPassword(password);
      const user = { id: crypto.randomUUID(), email, salt, hash };
      users.push(user);
      await saveUsers();
      setSession(req, res, user);
      res.status(201).json({ user: { id: user.id, email: user.email } });
    } catch (err) { console.error(err); res.status(500).json({ error: 'Unable to create account.' }); }
  });
  app.post('/api/auth/login', rateLimit, async (req, res) => {
    const email = emailOf(req.body?.email), password = req.body?.password;
    if (!validEmail(email) || typeof password !== 'string' || Buffer.byteLength(password) > 256) return res.status(401).json({ error: 'Invalid email or password.' });
    const user = users.find(user => user.email === email);
    try {
      if (!user || !(await checkPassword(password, user))) return res.status(401).json({ error: 'Invalid email or password.' });
      setSession(req, res, user);
      res.json({ user: { id: user.id, email: user.email } });
    } catch (err) { console.error(err); res.status(500).json({ error: 'Unable to log in.' }); }
  });
  app.post('/api/auth/logout', async (req, res) => {
    const session = readSession(getCookies(req)[COOKIE]);
    const user = session && users.find(item => item.id === session.userId);
    if (user) {
      const previous = user.sessionVersion || 0;
      user.sessionVersion = previous + 1;
      try { await saveUsers(); }
      catch (err) { user.sessionVersion = previous; console.error(err); return res.status(500).json({ error: 'Unable to log out securely.' }); }
    }
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${req.secure ? '; Secure' : ''}`);
    res.json({ ok: true });
  });
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until < now) attempts.delete(key);
  }, 600_000).unref();
}
