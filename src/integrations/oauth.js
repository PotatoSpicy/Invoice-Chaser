// Shared OAuth2 helpers for Xero and QuickBooks.
const crypto = require('crypto');
const db = require('../db');

const pending = new Map(); // state -> { userId, provider, expires }

const base = () => process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const redirectUri = (provider) => `${base()}/integrations/${provider}/callback`;

function newState(userId, provider) {
  const state = crypto.randomBytes(16).toString('hex');
  pending.set(state, { userId, provider, expires: Date.now() + 10 * 60 * 1000 });
  return state;
}

function consumeState(state, userId, provider) {
  const s = pending.get(state);
  pending.delete(state);
  return !!s && s.userId === userId && s.provider === provider && s.expires > Date.now();
}

async function tokenRequest(url, clientId, clientSecret, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${j.error_description || j.error || ''}`);
  return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: Date.now() + (j.expires_in - 60) * 1000 };
}

// Returns a valid access token, refreshing (and persisting rotated refresh tokens) if needed.
async function freshToken(conn, tokenUrl, clientId, clientSecret) {
  if (conn.expiresAt > Date.now()) return conn.accessToken;
  const t = await tokenRequest(tokenUrl, clientId, clientSecret, { grant_type: 'refresh_token', refresh_token: conn.refreshToken });
  db.update('connections', conn.id, t);
  return t.accessToken;
}

module.exports = { newState, consumeState, tokenRequest, freshToken, redirectUri };
