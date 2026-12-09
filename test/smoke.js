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

  // No duplicate emails: overlapping engine runs, and a double-clicked Send
  {
    const scheduler = require('../src/scheduler');
    const { sendReminder } = require('../src/mailer');
    const u = db.insert('users', { email: 'dup@example.com', autoSend: true });
    const c = db.insert('clients', { userId: u.id, name: 'Dup Co', email: 'ap@dup.example', paused: false });
    const inv = db.insert('invoices', { userId: u.id, clientId: c.id, number: 'DUP-1', amount: 100, currency: 'USD', dueDate: '2026-12-01', status: 'open', paused: false });
    await Promise.all([scheduler.runForUser(u, { sync: false }), scheduler.runForUser(u, { sync: false })]);
    assert.strictEqual(db.all('reminders', (x) => x.invoiceId === inv.id).length, 1, 'overlapping runs draft once');
    assert.strictEqual(db.all('outbox', (e) => e.userId === u.id).length, 1, 'overlapping runs send once');
    const inv2 = db.insert('invoices', { userId: u.id, clientId: c.id, number: 'DUP-2', amount: 100, currency: 'USD', dueDate: '2026-12-01', status: 'open', paused: false });
    const r2 = db.insert('reminders', { userId: u.id, invoiceId: inv2.id, clientId: c.id, step: 2, status: 'draft', subject: 's', body: 'b' });
    await Promise.all([sendReminder(r2.id), sendReminder(r2.id)]);
    assert.strictEqual(db.all('outbox', (e) => e.userId === u.id).length, 2, 'double-clicked Send delivers once');
  }
  ok('no duplicate emails from overlapping runs or a double-clicked Send');

  // Failed sends: retried automatically with auto-send, capped, and shown to manual users
  {
    const scheduler = require('../src/scheduler');
    const mk = (autoSend) => {
      const u = db.insert('users', { email: `retry${autoSend}@example.com`, autoSend });
      const c = db.insert('clients', { userId: u.id, name: 'Retry Co', email: 'ap@retry.example', paused: false });
      const inv = db.insert('invoices', { userId: u.id, clientId: c.id, number: 'R-1', amount: 100, currency: 'USD', dueDate: '2026-12-01', status: 'open', paused: false });
      return { u, inv };
    };
    const forInv = (inv) => db.all('reminders', (x) => x.invoiceId === inv.id);
    process.env.SMTP_HOST = '127.0.0.1'; process.env.SMTP_PORT = '1'; // nothing listens: every send fails
    const a = mk(true);
    await scheduler.runForUser(a.u, { sync: false });
    assert.strictEqual(forInv(a.inv)[0].status, 'failed');
    await scheduler.runForUser(a.u, { sync: false });
    await scheduler.runForUser(a.u, { sync: false });
    await scheduler.runForUser(a.u, { sync: false }); // 4th run: over the cap, no more tries
    assert.strictEqual(forInv(a.inv).length, 1, 'retries reuse the same reminder');
    assert.strictEqual(forInv(a.inv)[0].attempts, 3, 'stops after 3 attempts');
    const b = mk(true);
    await scheduler.runForUser(b.u, { sync: false });
    process.env.SMTP_HOST = ''; // email provider is back
    await scheduler.runForUser(b.u, { sync: false });
    assert.strictEqual(forInv(b.inv)[0].status, 'sent', 'retry succeeds once email works again');
    process.env.SMTP_HOST = '127.0.0.1';
    const m = mk(false);
    await scheduler.runForUser(m.u, { sync: false });
    const mr = forInv(m.inv)[0];
    db.update('reminders', mr.id, { status: 'failed', error: 'Mailbox unavailable' });
    await scheduler.runForUser(m.u, { sync: false });
    assert.strictEqual(forInv(m.inv).length, 1, 'manual mode: no duplicate draft after a failure');
    process.env.SMTP_HOST = '';
    const savedCookie = cookie;
    cookie = ''; await req('POST', '/signup', { name: 'M', email: 'manualfail@example.com', password: 'password123' });
    const mu = db.find('users', (x) => x.email === 'manualfail@example.com');
    db.update('reminders', mr.id, { userId: mu.id });
    const dash = await req('GET', '/dashboard');
    assert.ok(dash.text.includes('Not sent: Mailbox unavailable') && dash.text.includes('Try again'), 'failed reminder shown on dashboard');
    cookie = savedCookie;
  }
  ok('failed sends retry up to 3 times with auto-send, and show on the dashboard');

  // Editing the sequence: steps are matched by timing, not position
  {
    const scheduler = require('../src/scheduler');
    const u = db.insert('users', { email: 'seq@example.com', autoSend: true });
    const c = db.insert('clients', { userId: u.id, name: 'Seq Co', email: 'ap@seq.example', paused: false });
    const inv = db.insert('invoices', { userId: u.id, clientId: c.id, number: 'S-1', amount: 100, currency: 'USD', dueDate: '2026-11-01', status: 'open', paused: false });
    await scheduler.runForUser(u, { sync: false }); // 38 days overdue: the 30-day final reminder
    db.update('users', u.id, { sequence: [{ offset: 1, label: 'A', firmness: 2 }, { offset: 60, label: 'B', firmness: 4 }] });
    process.env.FAKE_TODAY = '2026-12-20'; // 49 days: nothing new is due, and the 1-day step isn't resent
    assert.strictEqual(await scheduler.runForUser(db.get('users', u.id), { sync: false }), 0);
    process.env.FAKE_TODAY = '2027-01-05'; // 65 days: the new 60-day step is due
    assert.strictEqual(await scheduler.runForUser(db.get('users', u.id), { sync: false }), 1, 'new step sends after a shortened sequence');
    const legacy = { step: 4, stepLabel: 'Final reminder' }; // saved before offsets existed
    assert.strictEqual(scheduler.reminderOffset(legacy, scheduler.DEFAULT_SEQUENCE), 30);
    process.env.FAKE_TODAY = '2026-12-09';
  }
  ok('editing the sequence never stalls or repeats reminders');

  // Time zones: "today" is the user's calendar day
  {
    const { today, withTz } = require('../src/dates');
    const saved = process.env.FAKE_TODAY; process.env.FAKE_TODAY = '';
    const kiritimati = withTz('Pacific/Kiritimati', () => today()); // UTC+14
    const niue = withTz('Pacific/Niue', () => today()); // UTC-11
    assert.notStrictEqual(kiritimati, niue, 'opposite sides of the date line differ');
    assert.strictEqual(withTz('Not/AZone', () => today()), withTz(null, () => today()), 'bad zone falls back to UTC');
    process.env.FAKE_TODAY = saved;
    cookie = ''; await req('POST', '/signup', { name: 'Tz', email: 'tz@example.com', password: 'password123', timezone: 'America/Chicago' });
    assert.strictEqual(db.find('users', (x) => x.email === 'tz@example.com').timezone, 'America/Chicago');
    await req('POST', '/settings', { name: 'Tz', timezone: 'Not/AZone' });
    assert.strictEqual(db.find('users', (x) => x.email === 'tz@example.com').timezone, '', 'invalid zone rejected');
  }
  ok('time zone saved at sign-up and used for "today"');

  // SEO: public pages are described and indexable; app pages are not
  {
    const saved = cookie; cookie = '';
    const home = await req('GET', '/');
    assert.ok(/<meta name="description" content="[^"]{120,160}">/.test(home.text), 'landing has a 120-160 char description');
    assert.ok(home.text.includes('"@type":"SoftwareApplication"') && home.text.includes('"@type":"FAQPage"'), 'landing structured data');
    const tpl = await req('GET', '/payment-reminder-email-templates');
    assert.strictEqual(tpl.status, 200);
    assert.strictEqual((tpl.text.match(/<h1/g) || []).length, 1);
    assert.strictEqual((tpl.text.match(/class="letter tpl-letter"/g) || []).length, 15, '5 steps x 3 tones');
    { const m = tpl.text.match(/[\s\S]{0,80}(undefined|NaN)[\s\S]{0,40}/); assert.ok(!m, 'templates fully filled in: ' + (m && m[0])); }
    const robots = await req('GET', '/robots.txt');
    assert.ok(robots.text.includes('Disallow: /dashboard') && robots.text.includes('Sitemap:'));
    const map = await req('GET', '/sitemap.xml');
    assert.ok(map.text.includes('/payment-reminder-email-templates</loc>'));
    const login = await req('GET', '/login');
    assert.ok(login.text.includes('<meta name="robots" content="noindex">'), 'login is noindex');
    cookie = saved;
  }
  ok('SEO: descriptions, structured data, templates page, robots.txt, sitemap, noindex');

  // Bad login
  cookie = '';
  r = await req('POST', '/login', { email: 'ryan@example.com', password: 'wrong-password' });
  assert.ok(r.text.includes('incorrect'));
  ok('wrong password rejected');

  server.close();
  console.log('\nAll smoke tests passed.');
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
