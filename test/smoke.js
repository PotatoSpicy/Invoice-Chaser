// End-to-end smoke test: boots the app on a temp datastore and walks the main flow.
// Run with: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chaser-'));
process.env.DATA_FILE = path.join(tmp, 'db.json');
process.env.FAKE_TODAY = '2026-12-09';
for (const k of ['ANTHROPIC_API_KEY', 'SMTP_HOST', 'RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID']) process.env[k] = '';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
process.env.ADMIN_PASSWORD = 'admin-test-pass';
process.env.WAITLIST_NOTIFY = '';

const app = require('../src/server');
const db = require('../src/db');
const billing = require('../src/billing');
const { parseCsv } = require('../src/importer');

let cookie = '';
let base;
async function req(method, url, form) {
  const res = await fetch(base + url, {
    method, redirect: 'manual',
    headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}

(async () => {
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const ok = (msg) => console.log('  ✓', msg);

  // CSV parser edge cases
  const rows = parseCsv('a,b\r\n"x, y","he said ""hi"""\n\n');
  assert.deepStrictEqual(rows, [{ a: 'x, y', b: 'he said "hi"' }]);
  ok('CSV parser handles quotes, commas, CRLF and blank lines');

  assert.strictEqual((await req('GET', '/')).status, 200);
  let r = await req('POST', '/signup', { name: 'Ryan Test', businessName: 'Test Studio', email: 'ryan@example.com', password: 'password123' });
  assert.strictEqual(r.status, 302); assert.ok(cookie.startsWith('sid='));
  ok('signup creates a session');

  r = await req('POST', '/invoices/import', { csv: fs.readFileSync(path.join(__dirname, '..', 'public', 'sample.csv'), 'utf8') });
  assert.match(decodeURIComponent(r.location), /4 added/);
  r = await req('POST', '/invoices/import', { csv: fs.readFileSync(path.join(__dirname, '..', 'public', 'sample.csv'), 'utf8') });
  assert.match(decodeURIComponent(r.location), /0 added, 4 updated/);
  assert.strictEqual(db.all('invoices').length, 4);
  assert.strictEqual(db.all('clients').length, 4);
  ok('CSV import is idempotent (4 invoices, 4 clients)');

  r = await req('POST', '/run-now');
  const drafts = db.all('reminders', (x) => x.status === 'draft');
  assert.strictEqual(drafts.length, 3, 'expected 3 drafts (1001 overdue, 1002 overdue, 1003 heads-up)');
  const byNum = Object.fromEntries(drafts.map((d) => [db.get('invoices', d.invoiceId).number, d]));
  assert.strictEqual(byNum['INV-1001'].step, 3);
  assert.ok(!/final/i.test(byNum['INV-1001'].subject), 'first contact must not be a final notice');
  assert.ok(byNum['INV-1001'].body.includes('https://pay.example.com/inv-1001'), 'payment link included');
  assert.ok(byNum['INV-1001'].body.startsWith('Hi Dana,'));
  assert.strictEqual(byNum['INV-1003'].step, 0);
  ok('engine drafts the right step per invoice; first contact is softened');

  r = await req('POST', '/run-now');
  assert.strictEqual(db.all('reminders').length, 3);
  ok('re-running does not duplicate reminders');

  const dash = await req('GET', '/dashboard');
  assert.ok(dash.text.includes('Waiting for your review') && dash.text.includes('INV-1002'));
  ok('dashboard lists drafts');

  // Edit then send one
  r = await req('POST', `/reminders/${byNum['INV-1002'].id}`, { subject: 'Custom subject', body: 'Custom <b>body</b>', action: 'send' });
  assert.strictEqual(db.get('reminders', byNum['INV-1002'].id).status, 'sent');
  assert.strictEqual(db.all('outbox')[0].subject, 'Custom subject');
  assert.strictEqual(db.all('outbox')[0].replyTo, 'ryan@example.com');
  const page = await req('GET', `/reminders/${byNum['INV-1002'].id}`);
  assert.ok(page.text.includes('Custom &lt;b&gt;body&lt;/b&gt;'), 'output is escaped');
  ok('edit + send goes to the outbox with reply-to set, HTML escaped');

  // Mark paid stops the pending draft
  r = await req('POST', `/invoices/${byNum['INV-1003'].invoiceId}/paid`);
  assert.strictEqual(db.get('reminders', byNum['INV-1003'].id).status, 'skipped');
  ok('marking paid skips pending drafts');

  r = await req('POST', '/reminders/send-all');
  assert.strictEqual(db.get('reminders', byNum['INV-1001'].id).status, 'sent');
  ok('approve & send all');

  // Next step later on: 2026-12-12 -> INV-1002 is 7 days overdue -> step 2, references history
  process.env.FAKE_TODAY = '2026-12-12';
  await req('POST', '/run-now');
  const followup = db.find('reminders', (x) => x.invoiceId === byNum['INV-1002'].invoiceId && x.step === 2);
  assert.ok(followup, 'follow-up step drafted');
  ok('sequence advances to the next step as days pass');

  // Client pause + tone
  const client = db.get('clients', byNum['INV-1002'].clientId);
  await req('POST', `/clients/${client.id}`, { name: client.name, email: client.email, contactName: 'Sam', tone: 'direct', notes: 'Pays on the 15th', paused: 'on' });
  assert.strictEqual(db.get('clients', client.id).tone, 'direct');
  assert.strictEqual(db.get('clients', client.id).paused, true);
  ok('client tone/notes/pause saved');

  // Sequence editing
  await req('POST', '/settings/sequence', [['offset', '1'], ['label', 'Nudge'], ['firmness', '2'], ['offset', '10'], ['label', 'Firm'], ['firmness', '4'], ['offset', ''], ['label', ''], ['firmness', '3']]);
  assert.deepStrictEqual(db.get('users', db.all('users')[0].id).sequence.map((s) => s.offset), [1, 10]);
  ok('custom sequence saved');

  // Pages render
  for (const p of ['/invoices', '/invoices?filter=paid', '/clients', '/settings', '/outbox', '/billing', `/invoices/${byNum['INV-1001'].invoiceId}`]) {
    assert.strictEqual((await req('GET', p)).status, 200, p);
  }
  ok('all pages render');

  // Isolation: second user can't see the first user's invoice
  const savedCookie = cookie; cookie = '';
  await req('POST', '/signup', { name: 'Other', email: 'other@example.com', password: 'password123' });
  assert.strictEqual((await req('GET', `/invoices/${byNum['INV-1001'].invoiceId}`)).status, 404);
  cookie = savedCookie;
  ok('users cannot access each other\'s data');

  // Stripe webhook signature
  const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { client_reference_id: db.all('users')[0].id, customer: 'cus_1', subscription: 'sub_1' } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', 'whsec_test').update(`${t}.${payload}`).digest('hex');
  assert.ok(billing.verifySignature(payload, `t=${t},v1=${sig}`, 'whsec_test'));
  assert.ok(!billing.verifySignature(payload, `t=${t},v1=${'0'.repeat(64)}`, 'whsec_test'));
  const wh = await fetch(base + '/billing/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body: payload });
  assert.strictEqual(wh.status, 200);
  assert.strictEqual(db.all('users')[0].plan, 'active');
  ok('Stripe webhook verifies signatures and activates the plan');

  // Bad login
  cookie = '';
  r = await req('POST', '/login', { email: 'ryan@example.com', password: 'wrong-password' });
  assert.ok(r.text.includes('incorrect'));
  ok('wrong password rejected');

  // Waitlist: double opt-in, no duplicates, owner view
  cookie = '';
  const land = await req('GET', '/');
  assert.ok(land.text.includes('Kruux') && land.text.includes('action="/waitlist"'));
  const three = await fetch(base + '/static/three/three.module.js');
  assert.strictEqual(three.status, 200);
  ok('landing page has the waitlist form and three.js is served locally');

  r = await req('POST', '/waitlist', { email: 'not-an-email', source: 'hero' });
  assert.strictEqual(r.status, 400);
  const json = async (form) => {
    const res = await fetch(base + '/waitlist', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    return { status: res.status, body: await res.json() };
  };
  let w = await json({ email: ' Maya@Studio.com ', source: 'hero' });
  assert.strictEqual(w.status, 200); assert.strictEqual(w.body.ok, true);
  w = await json({ email: 'maya@studio.com', source: 'footer' });
  assert.strictEqual(w.status, 200);
  assert.strictEqual(db.all('waitlist').length, 1, 'same email twice should not duplicate');
  const mails = db.all('outbox', (m) => m.to === 'maya@studio.com');
  assert.strictEqual(mails.length, 1, 'confirmation resend is throttled');
  const entry = db.all('waitlist')[0];
  assert.ok(mails[0].text.includes(`/waitlist/confirm/${entry.token}`));
  await json({ email: 'bot@spam.com', company: 'Acme' });
  assert.strictEqual(db.all('waitlist').length, 1, 'honeypot submissions are dropped');
  ok('waitlist signup validates, dedupes, throttles resends and drops bots');

  r = await req('GET', `/waitlist/confirm/${entry.token}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(db.all('waitlist')[0].confirmed, false, 'GET must not confirm (link scanners)');
  r = await req('POST', `/waitlist/confirm/${entry.token}`);
  assert.ok(r.text.includes('on the list'));
  assert.strictEqual(db.all('waitlist')[0].confirmed, true);
  assert.strictEqual((await req('POST', '/waitlist/confirm/bogus-token-that-is-long-enough')).status, 404);
  ok('confirmation needs a button press and a valid token');

  assert.strictEqual((await fetch(base + '/admin/waitlist')).status, 401);
  const auth = { authorization: 'Basic ' + Buffer.from('owner:admin-test-pass').toString('base64') };
  const admin = await fetch(base + '/admin/waitlist', { headers: auth });
  assert.ok((await admin.text()).includes('maya@studio.com'));
  const csv = await (await fetch(base + '/admin/waitlist.csv', { headers: auth })).text();
  assert.match(csv, /^email,confirmed/); assert.match(csv, /maya@studio\.com,yes/);
  ok('owner view and CSV export sit behind ADMIN_PASSWORD');

  await req('POST', `/waitlist/leave/${entry.token}`);
  assert.strictEqual(db.all('waitlist').length, 0);
  ok('leaving the waitlist deletes the address');

  server.close();
  console.log('\nAll smoke tests passed.');
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
