// sync-job — modern Netlify Function (v2 API, runs on the current runtime, no 4KB env limit).
// Original Lambda-style logic is preserved verbatim below; its handler is captured as
// __lambda and exposed through the standard modern (req -> Response) default export.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

/* ===================== original function logic ===================== */
// netlify/functions/sync-job.mjs
// ── Links the three main ProSale apps ──────────────────────────────────────
// Pushes a CRM job OUT to Timekeeper (ps_jobs) and Queue (sales) on ANY
// create/edit — not only at signing. Idempotent: each side is matched by job
// name and upserted, so it's safe to call repeatedly and never duplicates.
// The CRM calls this after saving a job; the DocuSign webhook can call it too.
//
// Design note (see the pre-launch security task): the three apps keep their own
// databases; this function is the single, server-side "link" between them so the
// sync logic lives in one place. Keys are read from env with safe fallbacks.

// Bump this whenever the function changes so we can confirm which build is LIVE:
// GET the function URL in a browser and check this value. 'routing-v2' = Tampa/FL
// routing + setup_fee_type are present. An older live build won't echo this.
const SYNC_VERSION = 'routing-v3-clearoutflat-2026-12-21';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://nryjcgdkofaizisdvegy.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

const TK_SUPABASE_URL = process.env.TK_SUPABASE_URL || 'https://sjendnrorytiiplizarx.supabase.co';
const TK_SUPABASE_KEY = process.env.TK_SUPABASE_KEY || 'sb_publishable_2vwN_oH8ucB5ZKqJciJghA_xBUhN5L8';

const QUEUE_SUPABASE_URL = process.env.QUEUE_SUPABASE_URL || 'https://spknnxbteuivcjmsxjpi.supabase.co';
const QUEUE_SUPABASE_KEY = process.env.QUEUE_SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InNwa25ueGJ0ZXVpdmNqbXN4anBpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM4NTI1NTEsImV4cCI6MjA4OTQyODU1MX0.A7gy3I2pj9rQ7zAZfTcfnjmZ9Zd3SRons8dGXx0JP6E';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

const num = v => (v === null || v === undefined || v === '') ? null : Number(v);
const sbHead = key => ({ apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' });

// Normalize "M/D/YYYY" or "YYYY-MM-DD" → "YYYY-MM-DD".
function parseDate(sd){
  sd = String(sd || '').trim();
  if (sd.includes('/')) { const [m, d, y] = sd.split('/'); return `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`; }
  return sd || null;
}

// Only mirror "real" jobs into Timekeeper — a draft/lead-stage job shouldn't
// clutter the staff time clock. Queue always gets a record but stays inactive
// until sale dates exist.
function isWorkable(j){
  const s = String(j.status || '').toLowerCase();
  return !!(
    j.sale_dates ||
    j.contract_status === 'signed' ||
    j.contract_sent_date ||
    ['scheduled','active','signed','completed','won'].some(x => s.includes(x))
  );
}

async function getJob(jobId){
  const res = await fetch(`${SUPABASE_URL}/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}&select=*`, { headers: sbHead(SUPABASE_KEY) });
  const rows = await res.json().catch(()=> []);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

// Compose a single-line address from the CRM job's separate parts (addr1/city/
// state/zip). The CRM stores address in pieces, so reading only j.address left
// Timekeeper with a stale/blank address — this fixes that.
function composeAddr(j){
  const line = [j.addr1, j.addr2].filter(Boolean).join(' ');
  const cityState = (j.city && j.state) ? `${j.city}, ${j.state}` : (j.city || j.state || '');
  const full = [line, cityState, j.zip].filter(Boolean).join(', ');
  return full || j.address || j.addr || null;
}

// Resolve which Timekeeper company/entity a CRM job belongs to, by reading the
// live ps_entities list (IDs differ per install, so we match on name). Florida
// jobs → Florida; warehouse / "WH" jobs → Warehouse; everything else → the
// estate-sale company (Cait's). Returns an entity id or null.
// ── Office / franchise routing ──────────────────────────────────────────────
// Which Timekeeper office a CRM job belongs to. Today there are two live offices:
// Mokena (PROSALE / Main) covers the Illinois territories, Tampa covers the Florida
// territories. So: Florida → TAMPA, everything else → PROSALE. PROSALE is the SAFE
// default — a job only leaves Mokena if it is clearly Florida, so Mokena jobs are
// never pulled out by accident.
//   When the franchise offering launches (Jan 2027), replace the state check with a
//   ZIP→franchise lookup table fed from the territory map — add offices as data, no
//   code change. The default stays PROSALE either way.
function resolveFranchiseId(j){
  const st = String(j.state||'').trim().toUpperCase();
  if (st === 'FL' || st === 'FLORIDA') return 'TAMPA';
  return 'PROSALE';
}

async function resolveEntityId(j, franchiseId){
  try {
    const res = await fetch(`${TK_SUPABASE_URL}/rest/v1/ps_entities?franchise_id=eq.${franchiseId||'PROSALE'}&select=id,name`, { headers: sbHead(TK_SUPABASE_KEY) });
    const ents = await res.json().catch(()=> []);
    if (!Array.isArray(ents) || !ents.length) return null;
    const find = sub => ents.find(e => String(e.name || '').toLowerCase().includes(sub));
    const tags = Array.isArray(j.type_tags) ? j.type_tags.join(' ') : String(j.type_tags || '');
    const s  = `${j.type || ''} ${tags} ${j.name || ''}`.toLowerCase();
    const st = String(j.state || '').toLowerCase();
    // Route by job type first (most specific), then location, then the default
    // estate-sale company. Each falls through if that entity doesn't exist.
    if (/\bwh\b/.test(s) || s.includes('warehouse'))     { const e = find('warehouse'); if (e) return e.id; }
    if (s.includes('moving') || s.includes('move'))      { const e = find('moving');    if (e) return e.id; }
    if (st === 'fl' || s.includes('florida'))            { const e = find('florida');   if (e) return e.id; }
    return (find('cait') || find('estate') || ents[0]).id;
  } catch(e){ console.error('resolveEntityId:', e.message); return null; }
}

// ── Timekeeper (ps_jobs) — linked by a durable source_job_id, full field map ──
async function syncTimekeeper(j){
  const clientName = j.client_name || j.client || '';
  const franchiseId = resolveFranchiseId(j);   // office: PROSALE (Mokena/Main) or TAMPA
  // Timekeeper job label = "LastName — City, ST" (e.g. "Smith — Tampa, FL").
  // Falls back gracefully: last name alone if no city is on file; the original
  // CRM job name if we can't derive a last name at all.
  const lastName  = clientName.trim().split(/\s+/).filter(Boolean).pop() || '';
  const cityState = (j.city && j.state) ? `${j.city}, ${j.state}` : (j.city || j.state || '');
  const name = (lastName && cityState) ? `${lastName} — ${cityState}`
             : (lastName || j.name || `Job ${j.id}`);

  // ── Note visibility routing for Timekeeper ────────────────────────────────
  // Timekeeper shows a job's `notes` field to EVERYONE (it's the only note the
  // staff clock-in and shift views render), and gates `manager_notes` to
  // managers/superadmins only. So we route by audience, not by field name:
  //   • STAFF should see ONLY the contract (client) notes  → `notes`
  //   • Consult / internal notes + private manager notes are MANAGER-ONLY
  //                                                        → `manager_notes`
  const _contractNotes = (j.client_notes || '').trim() || null;   // staff-safe
  const _consultNotes  = (j.notes        || '').trim() || null;   // internal
  const _privateNotes  = (j.manager_notes|| '').trim() || null;   // manager-only
  const _managerCombined = [
    _privateNotes,
    _consultNotes ? `Consult notes: ${_consultNotes}` : null,
  ].filter(Boolean).join('\n\n') || null;

  // Every field the Timekeeper job form shows, so a CRM edit fully fills it in.
  const payload = {
    name,
    addr:                 composeAddr(j),
    // On-site GPS pin the agent captured in the CRM job setup → Timekeeper clock-in geofence.
    // Sent ONLY when a pin exists, so it never wipes a manually-set coordinate.
    ...(j.gps_lat != null && j.gps_lng != null ? { geo_lat: Number(j.gps_lat), geo_lng: Number(j.gps_lng) } : {}),
    source_job_id:        j.id,                 // durable link — survives renames
    start_date:           j.start_date || null,
    end_date:             j.end_date || null,
    client:               clientName || null,
    // status is NOT sent on update — Timekeeper owns job status (active/closed). Set on insert only.
    notes:                _contractNotes,       // STAFF-visible = contract notes only
    franchise_id:         franchiseId,
    job_type:             'estate_sale',
    contract_status:      j.contract_status || null,
    signed_contract_url:  j.signed_pdf_url || null,
    contract_sent_date:   j.contract_sent_date || null,
    contract_signed_date: j.contract_signed_date || null,
    setup_week:           j.setup_week || null,
    sale_dates:           j.sale_dates || null,
    trash_day:            j.trash_day || null,
    tables_needed:        j.tables_needed || null,
    closing_date:         j.closing_date || null,
    client_name:          clientName || null,
    client_phone:         j.client_phone || null,
    client_email:         j.client_email || null,
    access_info:          j.access_info || null,
    fwd_payable:          j.fwd_payable || null,
    fwd_name:             j.fwd_name || null,
    fwd_address:          j.fwd_address || null,
    fwd_citystatezip:     j.fwd_city_state_zip || null,
    fwd_phone:            j.fwd_phone || null,
    fwd_email:            j.fwd_email || null,
    deposit_required:     !!j.deposit_required,
    deposit_amount:       num(j.deposit_amount),
    setup_mkt_fee:        num(j.setup_mkt_fee),
    setup_fee_type:       j.setup_fee_type || 'fixed',   // flat vs hourly — lets Timekeeper bill by the CRM Billing Type
    commission_pct:       num(j.commission_pct),
    setup_hourly:         num(j.setup_hourly),
    clearout:             j.clearout || null,
    clearout_hours:       num(j.clearout_hours),
    clearout_flat:        num(j.clearout_flat),   // negotiated flat clear-out price — overrides the hours formula when set
    clearout_deadline:    j.clearout_deadline || null,
    blowout:              !!j.blowout,
    blowout_pct:          num(j.blowout_pct),
    blowout_staff:        j.blowout_staff != null && j.blowout_staff !== '' ? Number(j.blowout_staff) : null,
    blowout_sale:         num(j.blowout_sale),
    blowout_base:         num(j.blowout_base),
    vehicles:             !!j.vehicles,
    vehicle_pct:          num(j.vehicle_pct),
    vehicle_min:          num(j.vehicle_min),
    consignment:          !!j.consignment,
    client_notes:         null,                 // contract notes already routed into `notes` above (avoid a duplicate staff-visible block)
    manager_notes:        _managerCombined,      // MANAGER-only = private manager notes + consult/internal notes
    // Client portal login — mirrored so a Timekeeper manager can read/resend it.
    portal_url:           j.portal_token ? `https://caits-client-portal.netlify.app/?code=${encodeURIComponent(j.portal_token)}` : null,
    portal_code:          j.portal_token || null,
  };

  const h = sbHead(TK_SUPABASE_KEY);
  const q = async path => { try { const r = await fetch(`${TK_SUPABASE_URL}/rest/v1/${path}`, { headers: h }); return await r.json(); } catch(e){ return []; } };

  // Find the Timekeeper job to update, in priority order:
  //  1) durable link (source_job_id === this CRM job id)
  //  2) legacy exact-name match
  //  3) exactly ONE unlinked Timekeeper job for the same client — auto-heals a
  //     job someone created by hand under a slightly different name (e.g.
  //     "Duffy — Estate Sale" vs the CRM's "Luke Duffy — Estate Sale").
  let match = null, by = '';
  let rows = await q(`ps_jobs?source_job_id=eq.${encodeURIComponent(j.id)}&select=id,entity_id,name,franchise_id`);
  if (Array.isArray(rows) && rows.length) { match = rows[0]; by = 'id'; }
  if (!match) {
    rows = await q(`ps_jobs?name=eq.${encodeURIComponent(name)}&select=id,entity_id,name,franchise_id`);
    if (Array.isArray(rows) && rows.length) { match = rows[0]; by = 'name'; }
  }
  if (!match && clientName) {
    rows = await q(`ps_jobs?client_name=eq.${encodeURIComponent(clientName)}&source_job_id=is.null&select=id,entity_id,name,franchise_id`);
    if (!(Array.isArray(rows) && rows.length)) rows = await q(`ps_jobs?client=eq.${encodeURIComponent(clientName)}&source_job_id=is.null&select=id,entity_id,name,franchise_id`);
    if (Array.isArray(rows) && rows.length === 1) { match = rows[0]; by = 'client'; }
  }

  if (match) {
    // Company/entity precedence: an explicit choice in the CRM wins; otherwise,
    // only fill it when the Timekeeper job has none (never stomp a manual TK pick),
    // routing by job type as the fallback.
    if (j.entity_id) payload.entity_id = j.entity_id;
    else if (!match.entity_id) { const eid = await resolveEntityId(j, franchiseId); if (eid) payload.entity_id = eid; }

    // ── Rename / office-move cascade ───────────────────────────────────────
    // Time logs (ps_time_logs.sale) and invoices (ps_invoices.job) are keyed by
    // the job NAME and tagged with the office (franchise_id). If either the name
    // OR the office changed since this job was last synced, those rows would be
    // orphaned (hours stop billing; a duplicate invoice appears; or the job lands
    // in Tampa while its hours/invoice stay in Main). So re-point them onto the
    // new name AND office FIRST, matched on the OLD name + OLD office so we only
    // move THIS job's rows.
    const oldName      = match.name || name;
    const oldFranchise = match.franchise_id || franchiseId;
    if (oldName !== name || oldFranchise !== franchiseId) {
      const enc = s => encodeURIComponent(s);
      const moveBody = JSON.stringify({ sale: name, franchise_id: franchiseId });
      const moveInv  = JSON.stringify({ job: name, franchise_id: franchiseId });
      // Re-point time logs onto the new name + office.
      try {
        await fetch(`${TK_SUPABASE_URL}/rest/v1/ps_time_logs?franchise_id=eq.${oldFranchise}&sale=eq.${enc(oldName)}`, {
          method: 'PATCH', headers: { ...h, Prefer: 'return=minimal' }, body: moveBody });
      } catch(e){ console.error('move cascade (time logs):', e.message); }
      // Re-point any invoice(s) onto the new name + office.
      try {
        await fetch(`${TK_SUPABASE_URL}/rest/v1/ps_invoices?franchise_id=eq.${oldFranchise}&job=eq.${enc(oldName)}`, {
          method: 'PATCH', headers: { ...h, Prefer: 'return=minimal' }, body: moveInv });
      } catch(e){ console.error('move cascade (invoices):', e.message); }
    }

    const up = await fetch(`${TK_SUPABASE_URL}/rest/v1/ps_jobs?id=eq.${encodeURIComponent(match.id)}`, {
      method: 'PATCH', headers: { ...h, Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
    if (!up.ok) throw new Error(`TK update: ${(await up.text()).slice(0,200)}`);
    return `updated (by ${by})`;
  } else {
    const eid = j.entity_id || await resolveEntityId(j, franchiseId); if (eid) payload.entity_id = eid;
    const ins = await fetch(`${TK_SUPABASE_URL}/rest/v1/ps_jobs`, {
      method: 'POST', headers: { ...h, Prefer: 'return=minimal' },
      body: JSON.stringify({ id: `job_${Date.now()}`, status: 'active', ...payload }) });
    if (!ins.ok) throw new Error(`TK insert: ${(await ins.text()).slice(0,200)}`);
    return 'inserted';
  }
}

// ── Queue (sales) — durable link by source_job_id, active only when dates exist ──
async function syncQueue(j){
  const name = j.name || `Sale ${j.id}`;
  // Queue's sales.address is NOT NULL — fall back to a placeholder when a job
  // has no address yet (a later save with the real address updates it).
  const addr = composeAddr(j) || 'TBD';
  const dates = String(j.sale_dates || '').split(',').map(s => s.trim()).filter(Boolean);
  const startDate = dates.length ? parseDate(dates[0]) : (j.start_date || null);
  const endDate   = dates.length > 1 ? parseDate(dates[dates.length - 1]) : (j.end_date || startDate);
  const goLive = !!startDate;                       // "only if sale dates are set"
  // Public sales queue: only the client/contract notes may ever surface here —
  // never the internal consult notes (j.notes).
  const notes = j.client_notes || null;
  const company = "Cait's Estates & Emporium";

  const h = sbHead(QUEUE_SUPABASE_KEY);
  const q = async path => { try { const r = await fetch(`${QUEUE_SUPABASE_URL}/rest/v1/${path}`, { headers: h }); return await r.json(); } catch(e){ return []; } };

  // Match by durable link first, then by name (legacy) so a rename never dupes.
  let match = null;
  let rows = await q(`sales?source_job_id=eq.${encodeURIComponent(j.id)}&select=id`);
  if (Array.isArray(rows) && rows.length) match = rows[0];
  if (!match) {
    rows = await q(`sales?name=eq.${encodeURIComponent(name)}&select=id`);
    if (Array.isArray(rows) && rows.length) match = rows[0];
  }

  const common = { name, address: addr, start_date: startDate, end_date: endDate,
    active: goLive, notes, company, source_job_id: j.id };

  if (match) {
    const up = await fetch(`${QUEUE_SUPABASE_URL}/rest/v1/sales?id=eq.${encodeURIComponent(match.id)}`, {
      method: 'PATCH', headers: { ...h, Prefer: 'return=minimal' }, body: JSON.stringify(common) });
    if (!up.ok) throw new Error(`Queue update: ${(await up.text()).slice(0,200)}`);
    return `updated (active=${goLive})`;
  } else {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'') + '_' + Date.now().toString(36);
    const ins = await fetch(`${QUEUE_SUPABASE_URL}/rest/v1/sales`, {
      method: 'POST', headers: { ...h, Prefer: 'return=minimal' },
      body: JSON.stringify({ ...common, come_on_in: false, appt_enabled: false, slug,
        opens_at: '09:00', closes_at: '15:00' }) });
    if (!ins.ok) throw new Error(`Queue insert: ${(await ins.text()).slice(0,200)}`);
    return `inserted (active=${goLive})`;
  }
}

const __lambda = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS, body: '' };
  // Health check: GET the function URL to see which build is live.
  if (event.httpMethod === 'GET')    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, version: SYNC_VERSION, routing: 'FL→TAMPA, else PROSALE' }) };
  if (event.httpMethod !== 'POST')   return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'Method Not Allowed' }) };

  try {
    const { jobId } = JSON.parse(event.body || '{}');
    if (!jobId) return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Missing jobId' }) };

    const job = await getJob(jobId);
    if (!job) return { statusCode: 404, headers: CORS, body: JSON.stringify({ error: 'Job not found' }) };

    const results = { timekeeper: null, queue: null };

    // Timekeeper — only for workable jobs (skip early drafts).
    if (isWorkable(job)) {
      try { results.timekeeper = await syncTimekeeper(job); }
      catch (e) { results.timekeeper = 'error'; console.error('sync-job TK:', e.message); }
    } else {
      results.timekeeper = 'skipped (draft)';
    }

    // Queue — always create/update; goes live only when dates exist.
    try { results.queue = await syncQueue(job); }
    catch (e) { results.queue = 'error'; console.error('sync-job Queue:', e.message); }

    return { statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, version: SYNC_VERSION, jobId, name: job.name, results }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: String(err.message || err) }) };
  }
};

/* =================== end original function logic =================== */

/* Modern Netlify Functions v2 entry — adapts the Lambda-style handler above. */
export default async (req, context) => {
  const url = new URL(req.url);
  const headers = {}; for (const [k, v] of req.headers) headers[k.toLowerCase()] = v;
  const qs = {}; for (const [k, v] of url.searchParams) qs[k] = v;
  let body = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') { try { body = await req.text(); } catch { body = null; } }
  const event = { httpMethod: req.method, path: url.pathname, rawUrl: req.url, headers,
    queryStringParameters: Object.keys(qs).length ? qs : null, body, isBase64Encoded: false };
  const r = (await __lambda(event, context || {})) || {};
  const h = new Headers(r.headers || {});
  if (r.multiValueHeaders) for (const [k, vals] of Object.entries(r.multiValueHeaders)) for (const v of [].concat(vals)) h.append(k, v);
  return new Response(r.body ?? '', { status: r.statusCode || 200, headers: h });
};
