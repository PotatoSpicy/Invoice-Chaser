// The reminder engine: decides which invoices need a reminder today, drafts it, and (optionally) sends it.
const db = require('./db');
const { today, addDays } = require('./dates');
const { draftReminder } = require('./ai');
const { sendReminder } = require('./mailer');
const billing = require('./billing');
const integrations = require('./integrations');

const DEFAULT_SEQUENCE = [
  { offset: -3, label: 'Friendly heads-up', firmness: 1 },
  { offset: 1, label: 'Just past due', firmness: 2 },
  { offset: 7, label: 'One-week follow-up', firmness: 3 },
  { offset: 14, label: 'Two-week follow-up', firmness: 4 },
  { offset: 30, label: 'Final reminder', firmness: 5 },
];

// Index of the furthest step whose date has arrived, or -1.
function currentStep(sequence, dueDate, on = today()) {
  let idx = -1;
  sequence.forEach((s, i) => { if (addDays(dueDate, s.offset) <= on) idx = i; });
  return idx;
}

function nextStepDate(user, inv) {
  const seq = user.sequence || DEFAULT_SEQUENCE;
  const sent = db.all('reminders', (r) => r.invoiceId === inv.id).map((r) => r.step);
  const maxDone = sent.length ? Math.max(...sent) : -1;
  const next = seq.findIndex((s, i) => i > maxDone && addDays(inv.dueDate, s.offset) > today());
  return next === -1 ? null : { date: addDays(inv.dueDate, seq[next].offset), label: seq[next].label };
}

async function processInvoice(user, inv) {
  if (inv.status !== 'open' || inv.paused) return null;
  const client = db.get('clients', inv.clientId);
  if (!client || client.paused || !client.email) return null;
  const seq = user.sequence || DEFAULT_SEQUENCE;
  const idx = currentStep(seq, inv.dueDate);
  if (idx < 0) return null;

  const existing = db.all('reminders', (r) => r.invoiceId === inv.id);
  if (existing.some((r) => r.step >= idx)) return null;
  // A newer step supersedes any draft that was never approved.
  for (const r of existing.filter((r) => r.status === 'draft')) db.update('reminders', r.id, { status: 'skipped', error: 'Superseded by a later step' });

  const history = existing.filter((r) => r.status === 'sent').sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const draft = await draftReminder({ user, client, invoice: inv, step: seq[idx], history });
  const reminder = db.insert('reminders', {
    userId: user.id, invoiceId: inv.id, clientId: client.id, step: idx, stepLabel: seq[idx].label,
    status: 'draft', subject: draft.subject, body: draft.body, aiGenerated: draft.aiGenerated, scheduledFor: today(),
  });
  if (user.autoSend && billing.isActive(user)) return sendReminder(reminder.id);
  return reminder;
}

// Invoices marked paid should never get the remaining drafts.
function cleanupSettled(userId) {
  for (const r of db.all('reminders', (x) => x.userId === userId && x.status === 'draft')) {
    const inv = db.get('invoices', r.invoiceId);
    if (!inv || inv.status !== 'open') db.update('reminders', r.id, { status: 'skipped', error: 'Invoice settled' });
  }
}

// One run per user at a time: the hourly tick and "Sync and check now" can overlap,
// and two runs would each draft (and auto-send) the same step.
const inFlight = new Set();
async function runForUser(user, opts) {
  if (inFlight.has(user.id)) return 0;
  inFlight.add(user.id);
  try { return await runUnlocked(user, opts); } finally { inFlight.delete(user.id); }
}

async function runUnlocked(user, { sync = true } = {}) {
  if (sync) await integrations.syncAll(user.id);
  cleanupSettled(user.id);
  let created = 0;
  for (const inv of db.all('invoices', (i) => i.userId === user.id && i.status === 'open')) {
    try { if (await processInvoice(user, inv)) created++; }
    catch (e) { console.error(`[engine] invoice ${inv.number}:`, e.message); }
  }
  return created;
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    for (const user of db.all('users')) await runForUser(user);
  } finally {
    running = false;
  }
}

function start() {
  const minutes = Number(process.env.SCHEDULER_MINUTES || 60);
  setTimeout(tick, 5000);
  setInterval(tick, minutes * 60 * 1000);
  console.log(`[engine] running every ${minutes} min`);
}

module.exports = { DEFAULT_SEQUENCE, currentStep, nextStepDate, processInvoice, runForUser, tick, start };
