const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./db');

const MAX_AGE_DAYS = 30;

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(value, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `sid=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function loadUser(req, res, next) {
  const sid = parseCookies(req.headers.cookie).sid;
  if (sid) {
    const s = db.find('sessions', (x) => x.id === sid);
    if (s && s.expiresAt > Date.now()) {
      req.user = db.get('users', s.userId);
      req.sid = sid;
    }
  }
  next();
}

function startSession(res, userId) {
  const id = crypto.randomBytes(32).toString('hex');
  db.insert('sessions', { id, userId, expiresAt: Date.now() + MAX_AGE_DAYS * 864e5 });
  res.setHeader('Set-Cookie', cookie(id, MAX_AGE_DAYS * 86400));
}

function endSession(req, res) {
  if (req.sid) db.remove('sessions', (s) => s.id === req.sid);
  res.setHeader('Set-Cookie', cookie('', 0));
}

const hashPassword = (p) => bcrypt.hash(p, 10);
const checkPassword = (p, h) => bcrypt.compare(p, h);

module.exports = { loadUser, startSession, endSession, hashPassword, checkPassword };
