// Table & Co. — inquiry form handler.
// Static site is served from assets; only POST /api/inquiry runs this code.
// Every inquiry is saved to D1 first (so none can be lost), then emailed.

const MAX_BODY = 20000;
const LIMITS = { name: 120, email: 200, event_date: 20, guests: 6, occasion: 60, message: 3000 };

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

// Blocked senders (name, case-insensitive): answered "ok" but nothing is stored or emailed.
// Add a word here to block a spammer (Audra, 2026-12-14: Robertnow).
const BLOCKED_NAMES = ['robertnow'];

export function parseInquiry(fields) {
  if (clean(fields._honey, 50)) return { spam: true };
  const nm = clean(fields.name, LIMITS.name).toLowerCase();
  if (BLOCKED_NAMES.some((w) => nm.includes(w))) return { spam: true };
  const d = {};
  for (const k of Object.keys(LIMITS)) d[k] = clean(fields[k], LIMITS[k]);
  const errors = [];
  if (!d.name) errors.push('name');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) errors.push('email');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.event_date)) errors.push('event_date');
  if (!/^\d{1,5}$/.test(d.guests) || Number(d.guests) < 1) errors.push('guests');
  return errors.length ? { errors } : { data: d };
}

async function save(env, d) {
  await env.DB.exec(
    'CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, name TEXT, email TEXT, event_date TEXT, guests TEXT, occasion TEXT, message TEXT, email_status TEXT)'
  );
  const r = await env.DB
    .prepare('INSERT INTO inquiries (created_at,name,email,event_date,guests,occasion,message,email_status) VALUES (?,?,?,?,?,?,?,?)')
    .bind(new Date().toISOString(), d.name, d.email, d.event_date, d.guests, d.occasion, d.message, 'pending')
    .run();
  return r.meta?.last_row_id ?? null;
}

// One retry after 1 s for a temporary failure. A plan/recipient refusal (E_RECIPIENT_PLAN_RESTRICTED: the address is
// not a verified destination on the Workers Free plan) is permanent and is not retried.
async function sendRetry(env, msg) {
  try { return await env.EMAIL.send(msg); }
  catch (e) {
    if (e && /RECIPIENT|NOT_ALLOWED|INVALID/i.test(String(e.code || e.message))) throw e;
    await new Promise((r) => setTimeout(r, 1000));
    return env.EMAIL.send(msg);
  }
}

async function notify(env, d) {
  const rows = [
    ['Name', d.name],
    ['Email', d.email],
    ['Event date', d.event_date],
    ['Guests', d.guests],
    ['Occasion', d.occasion || '—'],
    ['Message', d.message || '—'],
  ];
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n\nReply to this email to answer the customer.';
  const html =
    '<table cellpadding="6" style="font-family:Arial,sans-serif;font-size:15px;border-collapse:collapse">' +
    rows.map(([k, v]) => `<tr><td style="color:#666;vertical-align:top"><b>${esc(k)}</b></td><td style="white-space:pre-wrap">${esc(v)}</td></tr>`).join('') +
    '</table><p style="font-family:Arial,sans-serif;font-size:13px;color:#666">Reply to this email to answer the customer.</p>';
  const recipients = String(env.INQUIRY_TO).split(',').map((x) => x.trim()).filter(Boolean);
  // One message PER recipient: if one address is refused, the others still get it.
  const results = await Promise.allSettled(recipients.map((to) => sendRetry(env, {
    from: { email: env.INQUIRY_FROM, name: 'Table & Co. website' },
    to: [to],
    replyTo: { email: d.email, name: d.name },
    subject: `New inquiry — ${d.name} · ${d.event_date}`,
    text,
    html,
  })));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const errors = [];
  results.forEach((r, i) => { if (r.status === 'rejected') { const why = r.reason && (r.reason.code || r.reason.message) || 'unknown'; errors.push(recipients[i] + ': ' + why); console.error('inquiry email failed for', recipients[i], why); } });
  return { ok, total: recipients.length, errors };
}

async function verifyTurnstile(env, token, ip) {
  token = String(token || '');
  if (!token || token.length > 2048) return 'fail';
  try {
    const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
    if (ip) body.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return 'unreachable';
    const j = await r.json();
    return j && j.success === true ? 'ok' : 'fail';
  } catch (e) { console.error('turnstile unreachable', e && e.message); return 'unreachable'; }
}

export async function handleInquiry(request, env) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);
  let fields;
  try {
    const ct = request.headers.get('content-type') || '';
    fields = ct.includes('application/json')
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const parsed = parseInquiry(fields);
  if (parsed.spam) return json({ ok: true }); // pretend success to bots
  if (parsed.errors) return json({ ok: false, error: 'invalid', fields: parsed.errors }, 400);
  const d = parsed.data;

  // Cloudflare Turnstile (bot check). Enforced only when the TURNSTILE_SECRET secret exists.
  // Missing/failed token -> refused (the page shows our email address). If Cloudflare's check itself is unreachable we
  // do NOT lose a real customer: the inquiry goes through and is marked "unverified".
  let unverified = false;
  if (env.TURNSTILE_SECRET) {
    const v = await verifyTurnstile(env, fields['cf-turnstile-response'], request.headers.get('CF-Connecting-IP'));
    if (v === 'fail') return json({ ok: false, error: 'captcha' }, 403);
    if (v === 'unreachable') unverified = true;
  }

  let id = null, saved = false, sentCount = 0, total = 0, errors = [];
  try { id = await save(env, d); saved = true; } catch (e) { console.error('inquiry save failed', e && e.message); }
  try { const n = await notify(env, d); sentCount = n.ok; total = n.total; errors = n.errors || []; } catch (e) { errors.push('all: ' + (e && (e.code || e.message))); console.error('inquiry email failed', e && (e.code || e.message)); }
  if (saved && id != null) {
    // The exact error per refused address is kept in the status, so a failing inbox can be diagnosed from the database.
    const status = (sentCount === total && total > 0 ? 'sent' : sentCount > 0 ? `PARTIAL ${sentCount}/${total}` : 'FAILED') + (unverified ? ' (bot check unverified)' : '') + (errors.length ? ' · ' + errors.join(' | ').slice(0, 300) : '');
    try { await env.DB.prepare('UPDATE inquiries SET email_status=? WHERE id=?').bind(status, id).run(); } catch (e) { /* ignore */ }
  }
  // Success ONLY if at least one person was actually emailed. If nobody was emailed the visitor
  // sees the error + our email address (nothing silent); the inquiry is still saved in the database.
  if (sentCount === 0) return json({ ok: false, error: 'unavailable' }, 502);
  return json({ ok: true });
}


// Hourly safety net (cron "17 * * * *", Dec 2026): any inquiry of the last 48 h that was NOT fully emailed is sent
// ONCE to INQUIRY_ALERT (default: every address of INQUIRY_TO), then marked "alerted (…)". Every run is logged in the
// `checks` table, so we can prove the check really runs.
// Not fully emailed in the last 48 h and not yet alerted. "pending" younger than 10 min = being sent right now;
// older = the Worker died between saving and emailing -> it must be alerted too.
const UNSENT_SQL = (cols) => `SELECT ${cols} FROM inquiries WHERE email_status NOT LIKE 'sent%' AND email_status NOT LIKE 'alerted%' AND created_at > ? AND NOT (email_status = 'pending' AND created_at > ?)`;
const unsentArgs = () => [new Date(Date.now() - 48 * 3600 * 1000).toISOString(), new Date(Date.now() - 10 * 60 * 1000).toISOString()];

// GET /api/form-status — public, NO personal data. Read by the GitHub monitor in the metodas repo
// (.github/workflows/lead-monitor.yml). ok = hourly check ran < 90 min ago, its last alert went out, nothing unsent.
export async function formStatus(env) {
  const out = { ok: false, now: new Date().toISOString() };
  try {
    const last = await env.DB.prepare('SELECT ran_at, result FROM checks ORDER BY id DESC LIMIT 1').first();
    out.last_check_at = last ? last.ran_at : null;
    out.last_check_age_min = last ? Math.round((Date.now() - Date.parse(last.ran_at)) / 60000) : null;
    out.last_check_result = last ? String(last.result).replace(/[^\s@<>]+@[^\s@<>]+/g, '[email]').slice(0, 200) : null;
    const u = await env.DB.prepare(UNSENT_SQL('COUNT(*) AS n')).bind(...unsentArgs()).first();
    out.unsent_unalerted_48h = u ? u.n : null;
    const alertFailed = last && /alert sent 0\//.test(String(last.result));
    out.ok = !!last && out.last_check_age_min < 90 && out.unsent_unalerted_48h === 0 && !alertFailed;
  } catch (e) { out.error = String(e && e.message).slice(0, 200); }
  return json(out, out.ok ? 200 : 503);
}

export async function dailyCheck(env) {
  await env.DB.exec('CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY AUTOINCREMENT, ran_at TEXT NOT NULL, result TEXT)');
  const { results } = await env.DB
    .prepare(UNSENT_SQL('id, created_at, name, email, event_date, guests, occasion, message, email_status') + ' ORDER BY id')
    .bind(...unsentArgs()).all();
  let result = 'nothing to alert';
  if (results && results.length) {
    const to = String(env.INQUIRY_ALERT || env.INQUIRY_TO).split(',').map((x) => x.trim()).filter(Boolean);
    const body = results.map((r) => `#${r.id} ${r.created_at} [${r.email_status}]\n${r.name} <${r.email}> · ${r.event_date} · ${r.guests} guests · ${r.occasion || '—'}\n${r.message || ''}`).join('\n\n---\n\n');
    const sends = await Promise.allSettled(to.map((t) => sendRetry(env, {
      from: { email: env.INQUIRY_FROM, name: 'Table & Co. website' },
      to: [t],
      subject: `ATTENTION — ${results.length} website inquiry(ies) were not fully emailed`,
      text: 'These inquiries are saved but at least one recipient did not get the email. Please answer them:\n\n' + body,
    })));
    const okN = sends.filter((r) => r.status === 'fulfilled').length;
    sends.forEach((r, i) => { if (r.status === 'rejected') console.error('alert failed', to[i], r.reason && (r.reason.code || r.reason.message)); });
    result = `${results.length} inquiry(ies), alert sent ${okN}/${to.length}` + (okN < to.length ? ' · ' + sends.map((r, i) => r.status === 'rejected' ? to[i] + ': ' + (r.reason && (r.reason.code || r.reason.message)) : '').filter(Boolean).join(' | ') : '');
    if (okN) for (const r of results) await env.DB.prepare('UPDATE inquiries SET email_status=? WHERE id=?').bind(('alerted (' + r.email_status + ')').slice(0, 400), r.id).run();
  }
  await env.DB.prepare('INSERT INTO checks (ran_at, result) VALUES (?, ?)').bind(new Date().toISOString(), result.slice(0, 500)).run();
  return results ? results.length : 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/form-status' && request.method === 'GET') return formStatus(env);
    if (url.pathname === '/api/inquiry') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
      return handleInquiry(request, env);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) { ctx.waitUntil(dailyCheck(env)); },
};
