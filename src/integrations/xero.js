const { newState, tokenRequest, freshToken, redirectUri } = require('./oauth');

const TOKEN_URL = 'https://identity.xero.com/connect/token';
const configured = () => !!(process.env.XERO_CLIENT_ID && process.env.XERO_CLIENT_SECRET);
const scopes = () => process.env.XERO_SCOPES || 'openid profile email offline_access accounting.transactions.read accounting.contacts.read';

function authorizeUrl(userId) {
  const p = new URLSearchParams({
    response_type: 'code', client_id: process.env.XERO_CLIENT_ID, redirect_uri: redirectUri('xero'),
    scope: scopes(), state: newState(userId, 'xero'),
  });
  return `https://login.xero.com/identity/connect/authorize?${p}`;
}

async function exchangeCode(code) {
  const t = await tokenRequest(TOKEN_URL, process.env.XERO_CLIENT_ID, process.env.XERO_CLIENT_SECRET, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri('xero'),
  });
  const res = await fetch('https://api.xero.com/connections', { headers: { Authorization: `Bearer ${t.accessToken}` } });
  const tenants = await res.json();
  if (!res.ok || !tenants.length) throw new Error('No Xero organisation was authorised');
  return { ...t, tenantId: tenants[0].tenantId, accountName: tenants[0].tenantName };
}

function xeroDate(s, ms) {
  if (s) return s.slice(0, 10);
  const m = /\/Date\((\d+)/.exec(ms || '');
  return m ? new Date(Number(m[1])).toISOString().slice(0, 10) : null;
}

async function get(conn, path) {
  const token = await freshToken(conn, TOKEN_URL, process.env.XERO_CLIENT_ID, process.env.XERO_CLIENT_SECRET);
  const res = await fetch(`https://api.xero.com/api.xro/2.0/${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'xero-tenant-id': conn.tenantId, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Xero ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function fetchOpenInvoices(conn) {
  const invoices = [];
  for (let page = 1; page <= 50; page++) {
    const j = await get(conn, `Invoices?where=${encodeURIComponent('Type=="ACCREC"')}&Statuses=AUTHORISED&page=${page}`);
    invoices.push(...(j.Invoices || []));
    if ((j.Invoices || []).length < 100) break;
  }
  // Invoice payloads don't reliably include contact emails, so look contacts up in batches.
  const ids = [...new Set(invoices.map((i) => i.Contact?.ContactID).filter(Boolean))];
  const contacts = {};
  for (let i = 0; i < ids.length; i += 40) {
    const j = await get(conn, `Contacts?IDs=${ids.slice(i, i + 40).join(',')}`);
    for (const c of j.Contacts || []) contacts[c.ContactID] = c;
  }
  return invoices.filter((i) => i.AmountDue > 0).map((i) => {
    const c = contacts[i.Contact?.ContactID] || i.Contact || {};
    const person = [c.FirstName, c.LastName].filter(Boolean).join(' ');
    return {
      externalId: i.InvoiceID,
      number: i.InvoiceNumber || i.InvoiceID.slice(0, 8),
      amount: i.AmountDue,
      currency: i.CurrencyCode || 'USD',
      issueDate: xeroDate(i.DateString, i.Date),
      dueDate: xeroDate(i.DueDateString, i.DueDate),
      paymentUrl: '',
      status: 'open',
      client: { externalId: c.ContactID, name: c.Name || 'Xero contact', email: (c.EmailAddress || '').toLowerCase(), contactName: person },
    };
  });
}

module.exports = { configured, authorizeUrl, exchangeCode, fetchOpenInvoices };
