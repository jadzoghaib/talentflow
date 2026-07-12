/** Provision the TalentFlow workflows into n8n, idempotently.
 *
 * Dependency order (leaves first). Every workflow — including Execute Workflow
 * sub-workflows — must be activated to be published, or a parent that
 * references it cannot itself be published (n8n 2.x behavior).
 *
 *   talentflow/extract-profile     (leaf)                    -> __WF_PROFILE__
 *   talentflow/match-review        (leaf)                    -> __WF_MATCH__
 *   talentflow/intake-candidate    (calls profile + match)
 *   talentflow/weekly-calibration  (standalone schedule)
 *
 * Usage: node scripts/bootstrap-n8n.mjs
 * Env:   N8N_BASE_URL (default http://localhost:5678), N8N_API_KEY (required)
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// load .env (no dependency)
if (existsSync(join(ROOT, '.env'))) {
  for (const line of readFileSync(join(ROOT, '.env'), 'utf-8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '');
const KEY = process.env.N8N_API_KEY || '';
if (!KEY) { console.error('N8N_API_KEY missing — create one in n8n (Settings -> n8n API) and put it in .env'); process.exit(1); }

const ORDER = [
  ['talentflow-extract-profile.json', '__WF_PROFILE__'],
  ['talentflow-match-review.json', '__WF_MATCH__'],
  ['talentflow-intake-candidate.json', null],
  ['talentflow-weekly-calibration.json', null],
];

async function api(path, opts = {}) {
  const r = await fetch(`${BASE}/api/v1${path}`, {
    ...opts,
    headers: { 'X-N8N-API-KEY': KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  return r;
}

const existing = {};
let cursor = null;
do {
  const r = await api(`/workflows?limit=100${cursor ? `&cursor=${cursor}` : ''}`);
  const j = await r.json();
  for (const w of j.data || []) existing[w.name] = w.id;
  cursor = j.nextCursor;
} while (cursor);

const ids = {};
const created = [];
for (const [file, placeholder] of ORDER) {
  let raw = readFileSync(join(ROOT, 'n8n', 'workflows', file), 'utf-8');
  for (const [ph, wid] of Object.entries(ids)) raw = raw.split(ph).join(wid);
  const spec = JSON.parse(raw);
  const body = JSON.stringify({ name: spec.name, nodes: spec.nodes, connections: spec.connections, settings: spec.settings || {} });

  let r, action;
  if (existing[spec.name]) { r = await api(`/workflows/${existing[spec.name]}`, { method: 'PUT', body }); action = 'updated'; }
  else { r = await api('/workflows', { method: 'POST', body }); action = 'created'; }
  if (!r.ok) { console.error(`FAILED ${action} ${spec.name}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`); process.exit(1); }
  const wid = (await r.json()).id;
  created.push(wid);
  if (placeholder) ids[placeholder] = wid;
  console.log(`${action.padEnd(8)} ${spec.name.padEnd(32)} id=${wid}`);
}

console.log();
for (const wid of created) {
  const r = await api(`/workflows/${wid}/activate`, { method: 'POST' });
  console.log(`activate ${wid}: ${r.ok ? 'ok' : 'FAILED ' + (await r.text()).slice(0, 160)}`);
}

console.log(`\nIntake webhook: ${BASE}/webhook/talentflow-intake  (POST {name, email, cv_text})`);
