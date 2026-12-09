# Nudgely: invoice chaser for freelancers and small agencies

Nudgely sends polite, AI-drafted payment reminders for invoices from Stripe, QuickBooks Online, Xero or a CSV. Each client gets its own tone. Reminders stop as soon as an invoice is paid. The price is a flat $29/month.

"Nudgely" is a placeholder name, so check trademarks before you launch under it.

## Run it locally (Windows, Mac or Linux)

You need **Node.js 20 or newer** (https://nodejs.org). Then, in this folder:

```bash
npm install
copy .env.example .env      # on Mac/Linux: cp .env.example .env
npm start
```

Open http://localhost:3000, create an account and import `public/sample.csv` (there's a download link on the Invoices page). Then click **Sync & check now** on the dashboard.

Out of the box, without any keys, the app works like this:
- **AI drafting** uses built-in templates. Add `ANTHROPIC_API_KEY` to get Claude-written drafts that follow each client's tone, notes and reminder history.
- **Email** runs in *preview mode*. "Sent" emails land in the in-app **Outbox** and nothing leaves your machine.
- **Billing** is off, so every feature is unlocked.

`npm test` runs an end-to-end smoke test (signup, import, drafting, sending, paid detection, permissions, Stripe webhook).

## How the reminder engine works

The default sequence is: 3 days before due, then 1, 7, 14 and 30 days after. Users can edit it under Settings.

- The engine runs every `SCHEDULER_MINUTES` (default 60). It also runs when someone clicks **Sync & check now**.
- On each run it syncs any connected accounts. Invoices that are no longer open there are marked paid and their pending drafts are skipped.
- Each open invoice gets **one** reminder for the latest step whose date has arrived. Steps are never duplicated, and older unsent drafts are superseded.
- If an invoice's first reminder falls on a late step, firmness is capped at 3. Nobody gets "final notice" as a first email.
- Drafts wait on the dashboard for approval unless the user turns on **Auto-send**.
- Replies go to the user's own email (Reply-To), not to the app.
- Users can pause reminders per invoice or per client.
- Only one engine run per user happens at a time, and each reminder is claimed before it's sent, so a client never gets the same email twice.
- A failed send is retried on the next run when auto-send is on, up to 3 attempts. Failed reminders also show on the dashboard with **Try again**.
- Reminders are matched to steps by their timing (days from due), so editing the sequence never stalls or repeats a reminder.
- "Today" is the user's own calendar day. The time zone is taken from the browser at sign-up and can be changed under Settings.

## Steps that need a human

1. **Email domain**: sign up at Resend (or any SMTP provider) and verify your sending domain (SPF/DKIM/DMARC). Then set `RESEND_API_KEY` (or `SMTP_*`) and `EMAIL_FROM`.
2. **Xero**: create an app at developer.xero.com. Use the redirect URI `{BASE_URL}/integrations/xero/callback`, then set `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`. Xero apps created after March 2026 may need *granular* scopes (for example `accounting.invoices.read` instead of `accounting.transactions.read`), so set `XERO_SCOPES` to match your app's scope list. Going past 25 connected organisations requires Xero app certification.
3. **QuickBooks**: create an app at developer.intuit.com. Use the redirect URI `{BASE_URL}/integrations/quickbooks/callback`, then set `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`. Test with `QBO_ENV=sandbox`. Switching to production requires Intuit's app assessment.
4. **Stripe (customer invoices)**: no app registration is needed. Each user pastes a *restricted* key with read access to Invoices and Customers. An upgrade path is Stripe Connect OAuth.
5. **Stripe (your $29/mo billing)**: create a $29/month recurring price and set `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID`. Then add a webhook to `{BASE_URL}/billing/webhook` for `checkout.session.completed` and `customer.subscription.*` events, and set `STRIPE_WEBHOOK_SECRET`. Enable the Customer Portal in Stripe settings.
6. **Deploy**: any Node host with a persistent disk works (Render, Railway, Fly.io, a VPS). Set `NODE_ENV=production` and an `https://` `BASE_URL`.
7. **Search**: `BASE_URL` also drives canonical URLs, the social preview image (`public/og.png`) and the sitemap, so set it before launch. Then add the site to Google Search Console and Bing Webmaster Tools and submit `{BASE_URL}/sitemap.xml`.

## Before real customers: production checklist

- **Database**: `data/db.json` is fine for testing and a handful of users. Move to Postgres or Supabase before launch. All access goes through `src/db.js`, so that is the only file to swap.
- **Encrypt OAuth tokens and Stripe keys** at rest. They are stored in plain text in the JSON file today.
- Add password reset, email verification and rate limiting on login.
- Add an unsubscribe/"stop reminders" footer, and check the email rules (CAN-SPAM, GDPR) for your market.
- Add bounce handling (Resend and Postmark webhooks) so failed addresses get flagged on the client.
- Test the Xero and QuickBooks syncs against sandbox companies. That code follows their documented APIs but has not been run against live accounts yet.

## Project layout

```
src/server.js        routes
src/scheduler.js     reminder engine (which step, when, dedupe, auto-send)
src/ai.js            Claude drafting + template fallback
src/mailer.js        Resend / SMTP / preview outbox
src/importer.js      CSV parsing + invoice/client upserts
src/integrations/    stripe.js, xero.js, quickbooks.js, oauth.js
src/billing.js       $29/mo subscription via Stripe Checkout + webhook
src/views.js         server-rendered HTML
test/smoke.js        end-to-end test
```
