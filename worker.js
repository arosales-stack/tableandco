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

export function parseInquiry(fields) {
  if (clean(fields._honey, 50)) return { spam: true };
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
  const results = await Promise.allSettled(recipients.map((to) => env.EMAIL.send({
    from: { email: env.INQUIRY_FROM, name: 'Table & Co. website' },
    to: [to],
    replyTo: { email: d.email, name: d.name },
    subject: `New inquiry — ${d.name} · ${d.event_date}`,
    text,
    html,
  })));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  results.forEach((r, i) => { if (r.status === 'rejected') console.error('inquiry email failed for', recipients[i], r.reason && (r.reason.code || r.reason.message)); });
  return { ok, total: recipients.length };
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

  let id = null, saved = false, sentCount = 0, total = 0;
  try { id = await save(env, d); saved = true; } catch (e) { console.error('inquiry save failed', e && e.message); }
  try { const n = await notify(env, d); sentCount = n.ok; total = n.total; } catch (e) { console.error('inquiry email failed', e && (e.code || e.message)); }
  if (saved && id != null) {
    const status = sentCount === total && total > 0 ? 'sent' : sentCount > 0 ? `PARTIAL ${sentCount}/${total}` : 'FAILED';
    try { await env.DB.prepare('UPDATE inquiries SET email_status=? WHERE id=?').bind(status, id).run(); } catch (e) { /* ignore */ }
  }
  // Success ONLY if at least one person was actually emailed. If nobody was emailed the visitor
  // sees the error + our email address (nothing silent); the inquiry is still saved in the database.
  if (sentCount === 0) return json({ ok: false, error: 'unavailable' }, 502);
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/inquiry') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
      return handleInquiry(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
