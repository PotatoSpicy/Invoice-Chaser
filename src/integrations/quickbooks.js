const { newState, tokenRequest, freshToken, redirectUri } = require('./oauth');

const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const configured = () => !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET);
const apiBase = () => (process.env.QBO_ENV === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');

function authorizeUrl(userId) {
  const p = new URLSearchParams({
    client_id: process.env.QBO_CLIENT_ID, response_type: 'code', scope: 'com.intuit.quickbooks.accounting',
    redirect_uri: redirectUri('quickbooks'), state: newState(userId, 'quickbooks'),
  });
  return `https://appcenter.intuit.com/connect/oauth2?${p}`;
}

async function exchangeCode(code, realmId) {
  if (!realmId) throw new Error('QuickBooks did not return a company (realmId)');
  const t = await tokenRequest(TOKEN_URL, process.env.QBO_CLIENT_ID, process.env.QBO_CLIENT_SECRET, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri('quickbooks'),
  });
  return { ...t, realmId, accountName: `Company ${realmId}` };
}

async function query(conn, q) {
  const token = await freshToken(conn, TOKEN_URL, process.env.QBO_CLIENT_ID, process.env.QBO_CLIENT_SECRET);
  const url = `${apiBase()}/v3/company/${conn.realmId}/query?query=${encodeURIComponent(q)}&minorversion=75`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).QueryResponse || {};
}

async function fetchOpenInvoices(conn) {
  const invoices = [];
  for (let start = 1; start < 20000; start += 1000) {
    const r = await query(conn, `select * from Invoice where Balance > '0' STARTPOSITION ${start} MAXRESULTS 1000`);
    invoices.push(...(r.Invoice || []));
    if ((r.Invoice || []).length < 1000) break;
  }
  // Fill in missing emails from the customer records.
  const needEmail = [...new Set(invoices.filter((i) => !i.BillEmail?.Address).map((i) => i.CustomerRef?.value).filter(Boolean))];
  const customers = {};
  for (let i = 0; i < needEmail.length; i += 100) {
    const ids = needEmail.slice(i, i + 100).map((id) => `'${id.replace(/'/g, '')}'`).join(',');
    const r = await query(conn, `select * from Customer where Id in (${ids})`);
    for (const c of r.Customer || []) customers[c.Id] = c;
  }
  return invoices.map((i) => {
    const cust = customers[i.CustomerRef?.value] || {};
    return {
      externalId: i.Id,
      number: i.DocNumber || i.Id,
      amount: Number(i.Balance),
      currency: i.CurrencyRef?.value || 'USD',
      issueDate: i.TxnDate || null,
      dueDate: i.DueDate || null,
      paymentUrl: i.InvoiceLink || '',
      status: 'open',
      client: {
        externalId: i.CustomerRef?.value,
        name: i.CustomerRef?.name || cust.DisplayName || 'QuickBooks customer',
        email: (i.BillEmail?.Address || cust.PrimaryEmailAddr?.Address || '').toLowerCase(),
        contactName: [cust.GivenName, cust.FamilyName].filter(Boolean).join(' '),
      },
    };
  });
}

module.exports = { configured, authorizeUrl, exchangeCode, fetchOpenInvoices };
