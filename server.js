require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { supabase } = require('./lib/supabase');

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'changeme123'; // *** เปลี่ยนรหัสผ่านนี้ก่อนใช้งานจริง ***

const app = express();
app.use(express.json());
app.use('/static', express.static(path.join(__dirname, 'public')));

// ---------- Realtime (Server-Sent Events) ----------
// Every connected admin dashboard / live-wall screen keeps one open HTTP
// connection here. Whenever something changes (a prize is confirmed, the
// event is opened/closed) we push a tiny message to every connection, so
// those pages update instantly instead of waiting on a polling interval.
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  sseClients.add(res);
  const keepAlive = setInterval(() => res.write(':ping\n\n'), 20000);
  req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
});

// ---------- Helpers ----------

// Checks whether the draw is open. Also acts as the scheduled auto-open
// "alarm clock": if an admin has set a future open time (settings row
// `event_open_at`, an ISO timestamp) and that time has passed, this flips
// `event_open` to '1' itself, broadcasts the change to connected admin/live
// pages, and clears `event_open_at` (one-shot, same as a fired alarm) so a
// later manual close doesn't get immediately re-opened by the same schedule.
async function isEventOpen() {
  const { data, error } = await supabase.from('settings').select('key,value').in('key', ['event_open', 'event_open_at']);
  if (error) throw error;
  const map = Object.fromEntries((data || []).map(r => [r.key, r.value]));
  if (map.event_open === '1') return true;

  if (map.event_open_at) {
    const at = new Date(map.event_open_at);
    if (!isNaN(at.getTime()) && at.getTime() <= Date.now()) {
      const { error: upErr } = await supabase.from('settings').update({ value: '1' }).eq('key', 'event_open');
      if (upErr) throw upErr;
      await supabase.from('settings').delete().eq('key', 'event_open_at');
      broadcast('event_state', { open: true });
      return true;
    }
  }
  return false;
}

async function getBadge(token) {
  const { data, error } = await supabase.from('badges').select('*').eq('token', token).maybeSingle();
  if (error) throw error;
  return data;
}

async function getEmployee(empId) {
  const { data, error } = await supabase.from('employees').select('*').eq('emp_id', String(empId).trim()).maybeSingle();
  if (error) throw error;
  return data;
}

async function getPrize(prizeId) {
  if (!prizeId) return null;
  const { data, error } = await supabase.from('prizes').select('*').eq('id', prizeId).maybeSingle();
  if (error) throw error;
  return data;
}

function basicAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, pass] = Buffer.from(encoded, 'base64').toString().split(':');
    if (user === ADMIN_USER && pass === ADMIN_PASS) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Lucky Draw Admin"');
  return res.status(401).send('Authentication required');
}

function asyncRoute(fn) {
  return (req, res) => fn(req, res).catch(err => {
    console.error(err);
    res.status(500).json({ error: 'server_error' });
  });
}

// ---------- Employee-facing routes ----------

// This is the URL encoded in each badge's QR code.
app.get('/badge/:token', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'badge.html'));
});

// Tells the page whether the event is open yet, and (if this badge is
// already claimed) who by, so a re-scan of the same badge shows the result
// again instead of the entry form.
app.get('/api/badge/:token/status', asyncRoute(async (req, res) => {
  const open = await isEventOpen();
  if (!open) return res.json({ open: false });

  const badge = await getBadge(req.params.token);
  if (!badge) return res.status(404).json({ open: true, error: 'badge_not_found' });

  if (badge.claimed_by) {
    const emp = await getEmployee(badge.claimed_by);
    const prize = await getPrize(badge.prize_id);
    return res.json({
      open: true,
      claimed: true,
      employee: emp ? { name: emp.name, department: emp.department } : null,
      prize: prize ? { id: prize.id, name: prize.name, unit: prize.unit } : null,
    });
  }
  res.json({ open: true, claimed: false });
}));

// Step 1: employee types their emp_id. We look them up and show them the
// prize this badge carries WITHOUT committing anything yet, so they can
// back out if they typed the wrong emp_id. (Read-only preview — the actual
// atomic commit happens in the `confirm_claim` database function below.)
app.post('/api/badge/:token/preview', asyncRoute(async (req, res) => {
  if (!(await isEventOpen())) return res.status(409).json({ error: 'not_open' });

  const badge = await getBadge(req.params.token);
  if (!badge) return res.status(404).json({ error: 'badge_not_found' });

  const empId = String(req.body.emp_id || '').trim();
  if (!empId) return res.status(400).json({ error: 'missing_emp_id' });

  const emp = await getEmployee(empId);
  if (!emp) return res.status(404).json({ error: 'emp_not_found' });

  if (badge.claimed_by && badge.claimed_by !== empId) {
    return res.status(409).json({ error: 'badge_already_used' });
  }
  if (emp.drawn && emp.badge_token !== badge.token) {
    const prevPrize = await getPrize(emp.prize_id);
    return res.status(409).json({
      error: 'employee_already_drawn',
      prize: prevPrize ? { id: prevPrize.id, name: prevPrize.name, unit: prevPrize.unit } : null,
    });
  }

  const prize = await getPrize(badge.prize_id);
  res.json({
    ok: true,
    employee: { emp_id: emp.emp_id, name: emp.name, department: emp.department, company: emp.company },
    prize: { id: prize.id, name: prize.name, unit: prize.unit },
    alreadyConfirmed: !!badge.claimed_by,
  });
}));

// Step 2: employee confirms. This calls the `confirm_claim` Postgres
// function (scripts/schema.sql), which does the whole check-and-commit
// atomically in the database — the thing a JS transaction did before.
app.post('/api/badge/:token/confirm', asyncRoute(async (req, res) => {
  if (!(await isEventOpen())) return res.status(409).json({ error: 'not_open' });
  const empId = String(req.body.emp_id || '').trim();
  if (!empId) return res.status(400).json({ error: 'missing_emp_id' });

  const { data, error } = await supabase.rpc('confirm_claim', { p_token: req.params.token, p_emp_id: empId });
  if (error) { console.error(error); return res.status(500).json({ error: 'server_error' }); }
  if (data.error) return res.status(409).json(data);

  const emp = await getEmployee(empId);
  broadcast('claim', {
    emp_id: empId,
    name: emp ? emp.name : empId,
    department: emp ? emp.department : '',
    company: emp ? emp.company : '',
    prize: { id: data.prize.id, name: data.prize.name, unit: data.prize.unit },
    at: new Date().toISOString(),
  });

  res.json({ ok: true, prize: { id: data.prize.id, name: data.prize.name, unit: data.prize.unit } });
}));

// ---------- Admin routes ----------

app.get('/admin', basicAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/admin/summary', basicAuth, asyncRoute(async (req, res) => {
  const [{ count: totalEmployees }, { count: drawnCount }, { count: totalBadges }, { count: claimedBadges }] = await Promise.all([
    supabase.from('employees').select('*', { count: 'exact', head: true }),
    supabase.from('employees').select('*', { count: 'exact', head: true }).eq('drawn', true),
    supabase.from('badges').select('*', { count: 'exact', head: true }),
    supabase.from('badges').select('*', { count: 'exact', head: true }).not('claimed_by', 'is', null),
  ]);

  const { data: prizes, error: prizesErr } = await supabase.from('prizes').select('*').order('id');
  if (prizesErr) throw prizesErr;

  const { data: results, error: resultsErr } = await supabase
    .from('employees')
    .select('emp_id,name,company,department,drawn_at,prizes(id,name,unit)')
    .eq('drawn', true)
    .order('drawn_at', { ascending: false });
  if (resultsErr) throw resultsErr;

  const { data: schedRow } = await supabase.from('settings').select('value').eq('key', 'event_open_at').maybeSingle();

  res.json({
    eventOpen: await isEventOpen(),
    eventOpenAt: schedRow ? schedRow.value : null,
    totalEmployees, drawnCount, totalBadges, claimedBadges,
    prizes,
    results: results.map(r => ({
      emp_id: r.emp_id, name: r.name, company: r.company, department: r.department,
      drawn_at: r.drawn_at, prize_id: r.prizes?.id, prize_name: r.prizes?.name, unit: r.prizes?.unit,
    })),
  });
}));

app.post('/api/admin/event', basicAuth, asyncRoute(async (req, res) => {
  const open = !!req.body.open;
  const { error } = await supabase.from('settings').update({ value: open ? '1' : '0' }).eq('key', 'event_open');
  if (error) throw error;
  // A manual toggle (either direction) always cancels any pending scheduled
  // open — otherwise an admin who manually closes the event after a past
  // schedule would see it immediately flip back open on the next check.
  await supabase.from('settings').delete().eq('key', 'event_open_at');
  broadcast('event_state', { open });
  res.json({ ok: true, open });
}));

// Sets (or clears, with at: null) a one-shot scheduled auto-open time, so the
// draw can open on time even if nobody is at the admin dashboard to flip the
// switch. See isEventOpen() for how the schedule actually gets applied.
app.post('/api/admin/schedule', basicAuth, asyncRoute(async (req, res) => {
  const raw = req.body.at;
  if (raw === null || raw === undefined || raw === '') {
    await supabase.from('settings').delete().eq('key', 'event_open_at');
    return res.json({ ok: true, at: null });
  }
  const at = new Date(raw);
  if (isNaN(at.getTime())) return res.status(400).json({ error: 'invalid_date' });
  const iso = at.toISOString();

  const { data: existing } = await supabase.from('settings').select('key').eq('key', 'event_open_at').maybeSingle();
  if (existing) {
    const { error } = await supabase.from('settings').update({ value: iso }).eq('key', 'event_open_at');
    if (error) throw error;
  } else {
    const { error } = await supabase.from('settings').insert({ key: 'event_open_at', value: iso });
    if (error) throw error;
  }
  res.json({ ok: true, at: iso });
}));

app.get('/api/admin/export.csv', basicAuth, asyncRoute(async (req, res) => {
  const { data: rows, error } = await supabase
    .from('employees')
    .select('emp_id,name,company,department,division,section,position,badge_token,drawn_at,prizes(name,unit)')
    .order('emp_id');
  if (error) throw error;

  const header = ['emp_id','name','company','department','division','section','position','prize_name','unit','badge_token','drawn_at'];
  const flat = rows.map(r => ({
    emp_id: r.emp_id, name: r.name, company: r.company, department: r.department,
    division: r.division, section: r.section, position: r.position,
    prize_name: r.prizes?.name, unit: r.prizes?.unit, badge_token: r.badge_token, drawn_at: r.drawn_at,
  }));
  const csv = [header.join(',')].concat(
    flat.map(r => header.map(h => `"${(r[h] ?? '').toString().replace(/"/g, '""')}"`).join(','))
  ).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lucky_draw_results.csv"');
  res.send('﻿' + csv); // BOM so Thai text opens correctly in Excel
}));

// Admin-only: undo one employee's claim (mis-scan / wrong emp_id typed in),
// restoring stock and freeing the badge so it can be reused. Calls the
// `reset_claim` Postgres function so it's atomic too.
app.post('/api/admin/reset/:emp_id', basicAuth, asyncRoute(async (req, res) => {
  const { data: ok, error } = await supabase.rpc('reset_claim', { p_emp_id: req.params.emp_id });
  if (error) throw error;
  if (ok) broadcast('reset', { emp_id: req.params.emp_id });
  res.json({ ok });
}));

// Admin-only: for an employee whose physical QR turned out to be invalid
// (e.g. the badge row was removed by a stock reduction after the sheet was
// already printed) — picks a random still-unclaimed badge and claims it for
// them, exactly as if they'd scanned it themselves. Reuses the same atomic
// confirm_claim() function, so it can't double-claim or race with a real
// scan happening at the same time. Retries a few times in case two admin
// actions (or an admin action and a real scan) grab the same badge first.
app.post('/api/admin/emergency-draw', basicAuth, asyncRoute(async (req, res) => {
  const empId = String((req.body || {}).emp_id || '').trim();
  if (!empId) return res.status(400).json({ error: 'missing_emp_id' });

  const { data: emp, error: empErr } = await supabase.from('employees').select('*').eq('emp_id', empId).maybeSingle();
  if (empErr) throw empErr;
  if (!emp) return res.status(404).json({ error: 'emp_not_found' });
  if (emp.drawn) {
    const { data: prize } = await supabase.from('prizes').select('*').eq('id', emp.prize_id).maybeSingle();
    return res.status(409).json({ error: 'employee_already_drawn', prize });
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: candidates, error: pickErr } = await supabase
      .from('badges').select('token').is('claimed_by', null).limit(20);
    if (pickErr) throw pickErr;
    if (!candidates || candidates.length === 0) {
      return res.status(409).json({ error: 'no_badges_left' });
    }
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    const { data: result, error: claimErr } = await supabase.rpc('confirm_claim', { p_token: pick.token, p_emp_id: empId });
    if (claimErr) throw claimErr;
    if (result && result.ok) {
      broadcast('claim', { emp_id: empId });
      return res.json({ ok: true, prize: result.prize });
    }
    // Someone else grabbed that exact badge in the meantime — try again.
  }
  res.status(409).json({ error: 'retry_exhausted' });
}));

// Admin-only: reset EVERY drawn employee back to "not drawn", restoring all
// prize stock and freeing all badges so they can be scanned again. Reuses the
// same atomic reset_claim() function per employee (no direct table wipe), so
// it can't partially corrupt stock/badge counts even if it fails partway
// through. Intended for a full re-run of the draw — the admin page guards
// this behind a strong confirmation since it is fully destructive to results.
app.post('/api/admin/reset-all', basicAuth, asyncRoute(async (req, res) => {
  const { data: drawn, error: selErr } = await supabase
    .from('employees').select('emp_id').eq('drawn', true);
  if (selErr) throw selErr;

  let resetCount = 0;
  for (const row of drawn || []) {
    const { data: ok, error } = await supabase.rpc('reset_claim', { p_emp_id: row.emp_id });
    if (error) throw error;
    if (ok) resetCount++;
  }

  broadcast('reset', {});
  res.json({ ok: true, resetCount });
}));

// One-time admin tool: replace the whole prize catalog (and regenerate every
// badge/QR code) from data/prizes.json. Refuses to run if any employee has
// already drawn, since wiping badges would orphan their result. Safe to call
// again before the event opens — e.g. right after editing data/prizes.json.
// Admin tool: reduce one prize's stock by N units, WITHOUT touching any
// other prize's badges/QR codes. Unlike resync-catalog (which wipes and
// regenerates every token — a problem once badge sheets are printed), this
// only deletes N *unclaimed* badge rows belonging to the targeted prize, so
// every other already-printed QR stays valid. Refuses if N is more than
// what's still unclaimed for that prize (can't remove stock that's already
// in someone's hand).
app.post('/api/admin/reduce-stock', basicAuth, asyncRoute(async (req, res) => {
  const { prize_id, amount } = req.body || {};
  const n = Number(amount);
  if (!prize_id || !Number.isInteger(n) || n <= 0) {
    return res.status(400).json({ error: 'invalid_input', message: 'ต้องระบุ prize_id และ amount เป็นจำนวนเต็มบวก' });
  }

  const { data: prize, error: prizeErr } = await supabase.from('prizes').select('*').eq('id', prize_id).maybeSingle();
  if (prizeErr) throw prizeErr;
  if (!prize) return res.status(404).json({ error: 'prize_not_found' });

  const { data: unclaimed, error: badgeErr } = await supabase
    .from('badges').select('token').eq('prize_id', prize_id).is('claimed_by', null).limit(n);
  if (badgeErr) throw badgeErr;

  if (unclaimed.length < n) {
    return res.status(409).json({
      error: 'not_enough_unclaimed', requested: n, available: unclaimed.length,
      message: `ลดได้สูงสุดแค่ ${unclaimed.length} ชิ้น เพราะที่เหลือไม่พอ (มีคนจับไปแล้วบางส่วน)`,
    });
  }

  const { error: delErr } = await supabase.from('badges').delete().in('token', unclaimed.map(b => b.token));
  if (delErr) throw delErr;

  const { error: updErr } = await supabase.from('prizes').update({
    stock_total: prize.stock_total - n, stock_remaining: prize.stock_remaining - n,
  }).eq('id', prize_id);
  if (updErr) throw updErr;

  broadcast('reset', {});
  res.json({ ok: true, prize_id, removed: n, newStockTotal: prize.stock_total - n });
}));

// Admin tool: increase one prize's stock by N units — the mirror of
// reduce-stock. Generates N brand-new badge rows (fresh random tokens) for
// just that prize and bumps stock_total/stock_remaining. Doesn't touch any
// existing badge/QR, so already-printed sheets for other prizes (or this
// one's existing units) stay valid; only adds more.
app.post('/api/admin/increase-stock', basicAuth, asyncRoute(async (req, res) => {
  const { prize_id, amount } = req.body || {};
  const n = Number(amount);
  if (!prize_id || !Number.isInteger(n) || n <= 0) {
    return res.status(400).json({ error: 'invalid_input', message: 'ต้องระบุ prize_id และ amount เป็นจำนวนเต็มบวก' });
  }

  const { data: prize, error: prizeErr } = await supabase.from('prizes').select('*').eq('id', prize_id).maybeSingle();
  if (prizeErr) throw prizeErr;
  if (!prize) return res.status(404).json({ error: 'prize_not_found' });

  const { data: existing, error: tokErr } = await supabase.from('badges').select('token');
  if (tokErr) throw tokErr;
  const tokens = new Set(existing.map(b => b.token));
  const newRows = [];
  while (newRows.length < n) {
    const t = crypto.randomBytes(7).toString('base64url');
    if (tokens.has(t)) continue;
    tokens.add(t);
    newRows.push({ token: t, prize_id });
  }
  const { error: insErr } = await supabase.from('badges').insert(newRows);
  if (insErr) throw insErr;

  const { error: updErr } = await supabase.from('prizes').update({
    stock_total: prize.stock_total + n, stock_remaining: prize.stock_remaining + n,
  }).eq('id', prize_id);
  if (updErr) throw updErr;

  broadcast('reset', {});
  res.json({ ok: true, prize_id, added: n, newStockTotal: prize.stock_total + n });
}));

// Admin-only emergency repair: re-link specific EXISTING printed QR tokens
// (e.g. recovered from photos of physical badges that started showing
// "ไม่พบ QR นี้ในระบบ" after a stock reduction deleted their underlying
// row) back into the badges table, so those exact physical cards work
// again — no reprinting needed. Each token is assigned to a prize chosen
// at random, weighted by that prize's current remaining stock (same odds
// a real badge would have had), and that prize's stock_total/remaining is
// bumped by 1 to make room. Skips any token already present (so this is
// safe to re-run / call with a mixed batch).
app.post('/api/admin/restore-badges', basicAuth, asyncRoute(async (req, res) => {
  const tokensIn = (req.body || {}).tokens;
  if (!Array.isArray(tokensIn) || tokensIn.length === 0) {
    return res.status(400).json({ error: 'invalid_input', message: 'ต้องระบุ tokens เป็น array' });
  }
  // Accept either bare tokens or full /badge/<token> URLs.
  const tokens = tokensIn.map(t => {
    const m = String(t).match(/\/badge\/([^/?#]+)/);
    return m ? m[1] : String(t).trim();
  });

  const { data: existing, error: exErr } = await supabase.from('badges').select('token').in('token', tokens);
  if (exErr) throw exErr;
  const already = new Set(existing.map(b => b.token));
  const toRestore = tokens.filter(t => !already.has(t));

  const results = [];
  for (const token of toRestore) {
    const { data: prizes, error: prizeErr } = await supabase.from('prizes').select('*').gt('stock_remaining', 0);
    if (prizeErr) throw prizeErr;
    if (!prizes || prizes.length === 0) {
      results.push({ token, error: 'no_prizes_with_stock' });
      continue;
    }
    const totalWeight = prizes.reduce((s, p) => s + p.stock_remaining, 0);
    let r = Math.random() * totalWeight;
    let chosen = prizes[prizes.length - 1];
    for (const p of prizes) {
      if (r < p.stock_remaining) { chosen = p; break; }
      r -= p.stock_remaining;
    }

    const { error: insErr } = await supabase.from('badges').insert({ token, prize_id: chosen.id });
    if (insErr) { results.push({ token, error: insErr.message }); continue; }
    const { error: updErr } = await supabase.from('prizes').update({
      stock_total: chosen.stock_total + 1, stock_remaining: chosen.stock_remaining + 1,
    }).eq('id', chosen.id);
    if (updErr) throw updErr;
    results.push({ token, ok: true, prize_id: chosen.id, prize_name: chosen.name });
  }

  broadcast('reset', {});
  res.json({ ok: true, alreadyPresent: tokens.filter(t => already.has(t)), restored: results });
}));

app.post('/api/admin/resync-catalog', basicAuth, asyncRoute(async (req, res) => {
  const { count: drawnCount, error: drawnErr } = await supabase
    .from('employees').select('*', { count: 'exact', head: true }).eq('drawn', true);
  if (drawnErr) throw drawnErr;
  if (drawnCount > 0) {
    res.status(409).json({ error: 'already_drawn', drawnCount, message: 'มีพนักงานจับฉลากไปแล้ว ปฏิเสธการรีเซ็ตแคตตาล็อก' });
    return;
  }

  const prizes = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'prizes.json'), 'utf8'));

  const { error: delBadgesErr } = await supabase.from('badges').delete().neq('token', '__none__');
  if (delBadgesErr) throw delBadgesErr;
  const { error: delPrizesErr } = await supabase.from('prizes').delete().neq('id', '__none__');
  if (delPrizesErr) throw delPrizesErr;

  const prizeRows = prizes.map(p => ({ id: p.id, name: p.name, unit: p.unit, stock_total: p.stock, stock_remaining: p.stock }));
  const { error: insPrizesErr } = await supabase.from('prizes').insert(prizeRows);
  if (insPrizesErr) throw insPrizesErr;

  const rows = [];
  for (const p of prizes) for (let i = 0; i < p.stock; i++) rows.push(p.id);
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  const tokens = new Set();
  const badgeRows = rows.map(prizeId => {
    let t = crypto.randomBytes(7).toString('base64url');
    while (tokens.has(t)) t = crypto.randomBytes(7).toString('base64url');
    tokens.add(t);
    return { token: t, prize_id: prizeId };
  });
  for (let i = 0; i < badgeRows.length; i += 500) {
    const { error } = await supabase.from('badges').insert(badgeRows.slice(i, i + 500));
    if (error) throw error;
  }

  broadcast('reset', {});
  res.json({ ok: true, prizeCount: prizeRows.length, totalStock: rows.length, badgeCount: badgeRows.length });
}));

// Admin tool: sync the employee roster to data/employees.json WITHOUT
// disturbing anyone who has already drawn. Upserts everyone in the new
// file (adds new hires, updates name/dept/etc for existing ones), and only
// deletes employees who are no longer in the file AND have not drawn —
// anyone who already has a result stays untouched even if removed upstream.
app.post('/api/admin/resync-employees', basicAuth, asyncRoute(async (req, res) => {
  const employees = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'employees.json'), 'utf8'));
  const newIds = employees.map(e => e.emp_id);

  const empRows = employees.map(e => ({
    emp_id: e.emp_id, name: e.name, company: e.company, department: e.department,
    division: e.division, section: e.section, position: e.position,
  }));
  for (let i = 0; i < empRows.length; i += 500) {
    const { error } = await supabase.from('employees').upsert(empRows.slice(i, i + 500), { onConflict: 'emp_id' });
    if (error) throw error;
  }

  const { data: toRemove, error: selErr } = await supabase
    .from('employees').select('emp_id').eq('drawn', false).not('emp_id', 'in', `(${newIds.map(id => `"${id}"`).join(',')})`);
  if (selErr) throw selErr;
  let removedCount = 0;
  if (toRemove && toRemove.length) {
    const { error: delErr } = await supabase.from('employees').delete().in('emp_id', toRemove.map(r => r.emp_id));
    if (delErr) throw delErr;
    removedCount = toRemove.length;
  }

  broadcast('reset', {});
  res.json({ ok: true, employeeCount: empRows.length, removedCount });
}));

// Printable blank name-tag badge sheet, generated live from the current
// `badges` table — same output as scripts/generate_badges.js, just served
// over HTTP so it can be regenerated without shell access to the DB.
// Deliberately shows no prize info (that's the surprise); see that script's
// header comment for the full rationale.
app.get('/api/admin/badges.html', basicAuth, asyncRoute(async (req, res) => {
  const { data: badges, error } = await supabase.from('badges').select('token').order('token');
  if (error) throw error;

  const baseUrl = `${req.protocol}://${req.get('host')}`;
  const cells = [];
  for (const b of badges) {
    const url = `${baseUrl}/badge/${b.token}`;
    const dataUrl = await QRCode.toDataURL(url, { width: 220, margin: 1 });
    cells.push(`
      <div class="badge">
        <div class="nameline">ชื่อ: ________________________</div>
        <img src="${dataUrl}" width="110" height="110" />
        <div class="hint">สแกนตอนเย็นเพื่อลุ้นของรางวัล</div>
      </div>`);
  }

  res.send(`<!DOCTYPE html>
<html lang="th"><head><meta charset="UTF-8"><title>ป้ายชื่อ QR Code (เปล่า - ให้พนักงานเขียนชื่อเอง)</title>
<style>
  @page { size: A4; margin: 10mm; }
  body { font-family: 'Tahoma', sans-serif; margin:0; }
  .grid { display:grid; grid-template-columns: repeat(3, 1fr); gap:6mm; }
  .badge { border:1px dashed #999; border-radius:8px; padding:10px 8px; text-align:center; page-break-inside: avoid; }
  .nameline{ font-size:11px; color:#555; margin-bottom:8px; }
  .hint{ font-size:9px; color:#888; margin-top:4px; }
  img{ display:block; margin:0 auto; }
</style></head>
<body><div class="grid">${cells.join('\n')}</div></body></html>`);
}));

// Private manifest (badge token -> prize), for organizers only — never
// share this with employees, it reveals which badge carries which prize.
// Plain JSON list of current badge tokens (no prize info) — used to feed
// the branded badge-card artwork generator, which runs outside this server.
app.get('/api/admin/badges-tokens.json', basicAuth, asyncRoute(async (req, res) => {
  const { data: badges, error } = await supabase.from('badges').select('token').order('token');
  if (error) throw error;
  res.json({ tokens: badges.map(b => b.token) });
}));

// Admin-only: which prize sits behind every QR that hasn't been scanned yet.
// Lets the organizer confirm live, as stock gets thin near the end of the
// event, exactly what's left and that nothing is about to come up empty —
// never shown to employees or on the public /live wall.
app.get('/api/admin/badges-remaining', basicAuth, asyncRoute(async (req, res) => {
  const { data: badges, error } = await supabase
    .from('badges')
    .select('token, prize_id, prizes(name, unit)')
    .is('claimed_by', null)
    .order('token');
  if (error) throw error;

  const { data: prizes, error: prizeErr } = await supabase
    .from('prizes').select('id, stock_total');
  if (prizeErr) throw prizeErr;
  const stockTotalById = Object.fromEntries(prizes.map(p => [p.id, p.stock_total]));

  const list = badges.map(b => ({
    token: b.token, prize_id: b.prize_id,
    prize_name: b.prizes?.name || '(ไม่ทราบ)', unit: b.prizes?.unit || '',
  }));

  const byPrize = {};
  for (const b of list) {
    const key = b.prize_id || b.prize_name;
    if (!byPrize[key]) {
      byPrize[key] = {
        prize_name: b.prize_name, unit: b.unit, count: 0,
        stock_total: stockTotalById[b.prize_id] ?? null,
      };
    }
    byPrize[key].count++;
  }

  // Scarcest prizes first (the "grand prizes" — low total stock) so the
  // organizer spots at a glance which ones are still sitting unclaimed.
  const byPrizeSorted = Object.values(byPrize).sort((a, b) =>
    (a.stock_total ?? 999) - (b.stock_total ?? 999));

  res.json({ total: list.length, byPrize: byPrizeSorted, badges: list });
}));

// Admin-only: quick single-token lookup — "this one QR, what prize is it
// and has it been claimed?" Accepts either a bare token or a full
// /badge/<token> URL (e.g. pasted straight from a scanned QR).
app.get('/api/admin/badge-lookup', basicAuth, asyncRoute(async (req, res) => {
  let q = (req.query.q || '').toString().trim();
  const m = q.match(/\/badge\/([^/?#]+)/);
  if (m) q = m[1];
  if (!q) return res.status(400).json({ error: 'missing_query' });

  const { data: badge, error } = await supabase
    .from('badges').select('token, claimed_by, claimed_at, prizes(name, unit)')
    .eq('token', q).maybeSingle();
  if (error) throw error;
  if (!badge) return res.json({ found: false });

  let claimedByName = null;
  if (badge.claimed_by) {
    const { data: emp } = await supabase.from('employees').select('name').eq('emp_id', badge.claimed_by).maybeSingle();
    claimedByName = emp?.name || badge.claimed_by;
  }

  const badgeUrl = `${req.protocol}://${req.get('host')}/badge/${badge.token}`;
  const qrDataUrl = await QRCode.toDataURL(badgeUrl, { width: 200, margin: 1 });

  res.json({
    found: true, token: badge.token, qr_data_url: qrDataUrl,
    prize_name: badge.prizes?.name || '(ไม่ทราบ)', unit: badge.prizes?.unit || '',
    claimed: !!badge.claimed_by, claimed_by_emp_id: badge.claimed_by,
    claimed_by_name: claimedByName, claimed_at: badge.claimed_at,
  });
}));

app.get('/api/admin/badges-manifest.csv', basicAuth, asyncRoute(async (req, res) => {
  const { data: badges, error } = await supabase
    .from('badges').select('token, prizes(name, unit)').order('token');
  if (error) throw error;

  const rows = [['badge_token', 'prize_name', 'unit']].concat(
    badges.map(b => [b.token, b.prizes?.name || '', b.prizes?.unit || ''])
  );
  const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="admin_manifest.csv"');
  res.send('﻿' + csv);
}));

// Public "big screen" live wall — meant to be projected at the venue.
// No admin auth: it only ever shows names/prizes that are already
// announced out loud at the event, same info the badge page itself shows.
app.get('/live', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'live.html'));
});

app.get('/api/live/recent', asyncRoute(async (req, res) => {
  const { data: results, error } = await supabase
    .from('employees')
    .select('emp_id,name,company,department,drawn_at,prizes(id,name,unit)')
    .eq('drawn', true)
    .order('drawn_at', { ascending: false })
    .limit(30);
  if (error) throw error;

  res.json({
    eventOpen: await isEventOpen(),
    results: results.map(r => ({
      emp_id: r.emp_id, name: r.name, company: r.company, department: r.department,
      drawn_at: r.drawn_at, prize_id: r.prizes?.id, prize_name: r.prizes?.name, unit: r.prizes?.unit,
    })),
  });
}));

app.listen(PORT, () => {
  console.log(`Lucky draw server running at http://localhost:${PORT}`);
  console.log(`Admin dashboard: http://localhost:${PORT}/admin  (user: ${ADMIN_USER})`);
});

// Proactively check the scheduled auto-open time every 20s while the process
// is alive (e.g. kept awake by an open admin/live-wall SSE connection), so the
// draw can flip open right on time instead of waiting for the next incoming
// request. NOTE: Render's free tier puts the whole process to sleep after
// ~15 minutes with no traffic — this interval (like everything else here)
// only runs while the server is actually awake, so a schedule still needs
// something to hit the site around that time to wake it up first.
setInterval(() => {
  isEventOpen().catch((e) => console.error('scheduled auto-open check failed:', e.message));
}, 20000);
