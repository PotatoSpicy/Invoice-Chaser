const db = require('../db');
const { upsertInvoice, closeMissing } = require('../importer');

const providers = {
  stripe: require('./stripe'),
  xero: require('./xero'),
  quickbooks: require('./quickbooks'),
};

const LABELS = { stripe: 'Stripe', xero: 'Xero', quickbooks: 'QuickBooks Online' };

function connectionFor(userId, provider) {
  return db.find('connections', (c) => c.userId === userId && c.provider === provider);
}

async function syncOne(conn) {
  const rows = await providers[conn.provider].fetchOpenInvoices(conn);
  const counts = { created: 0, updated: 0, skipped: 0 };
  for (const row of rows) {
    const r = upsertInvoice(conn.userId, row, conn.provider);
    if (r === 'created') counts.created++;
    else if (r === 'updated') counts.updated++;
    else counts.skipped++;
  }
  counts.closed = closeMissing(conn.userId, conn.provider, rows.map((r) => r.externalId));
  db.update('connections', conn.id, { lastSyncAt: new Date().toISOString(), lastError: null });
  return counts;
}

async function syncAll(userId) {
  const results = {};
  for (const conn of db.all('connections', (c) => c.userId === userId)) {
    try { results[conn.provider] = await syncOne(conn); }
    catch (e) {
      console.error(`[sync] ${conn.provider} failed for ${userId}:`, e.message);
      db.update('connections', conn.id, { lastError: e.message });
      results[conn.provider] = { error: e.message };
    }
  }
  return results;
}

module.exports = { providers, LABELS, connectionFor, syncOne, syncAll };
