// Pulls open invoices from the user's OWN Stripe account using a restricted read-only key they paste in.
// (Upgrade path: Stripe Connect OAuth, so users click "Connect" instead of pasting a key.)
const { normalizeDate } = require('../dates');

async function api(key, path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`https://api.stripe.com/v1/${path}${qs ? '?' + qs : ''}`, { headers: { Authorization: `Bearer ${key}` } });
  const j = await res.json();
  if (!res.ok) throw new Error(`Stripe: ${j.error?.message || res.status}`);
  return j;
}

async function verify(key) {
  await api(key, 'invoices', { limit: '1' });
}

async function fetchOpenInvoices(conn) {
  const out = [];
  let starting_after;
  for (let page = 0; page < 20; page++) {
    const params = { status: 'open', limit: '100' };
    if (starting_after) params.starting_after = starting_after;
    const j = await api(conn.apiKey, 'invoices', params);
    for (const inv of j.data) {
      const due = inv.due_date ? new Date(inv.due_date * 1000).toISOString() : null;
      out.push({
        externalId: inv.id,
        number: inv.number || inv.id,
        amount: inv.amount_remaining / 100,
        currency: (inv.currency || 'usd').toUpperCase(),
        issueDate: normalizeDate(new Date(inv.created * 1000).toISOString()),
        dueDate: due ? normalizeDate(due) : null,
        paymentUrl: inv.hosted_invoice_url || '',
        status: 'open',
        client: { externalId: typeof inv.customer === 'string' ? inv.customer : inv.customer?.id, name: inv.customer_name || inv.customer_email || 'Stripe customer', email: (inv.customer_email || '').toLowerCase() },
      });
    }
    if (!j.has_more) break;
    starting_after = j.data[j.data.length - 1].id;
  }
  return out;
}

module.exports = { verify, fetchOpenInvoices };
