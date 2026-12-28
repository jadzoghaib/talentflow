/** End-to-end smoke test: drives a real application through the live n8n
 * pipeline and asserts the funnel state the recruiter would see.
 *
 * Requires: app running (node server/main.ts), n8n running with the four
 * workflows bootstrapped and active.
 *
 * Usage: node scripts/e2e.mjs
 */
const APP = `http://localhost:${process.env.TALENTFLOW_PORT || 8200}`;
const EMAIL = `e2e-${Date.now()}@example.com`;

const password = process.env.TALENTFLOW_UI_PASSWORD;
const headers = { 'Content-Type': 'application/json', ...(password && { Authorization: `Basic ${Buffer.from(`e2e:${password}`).toString('base64')}` }) };
const api = async (path, opts = {}) => {
  const r = await fetch(`${APP}${path}`, { headers, ...opts });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};
const fail = m => { console.error(`✗ ${m}`); process.exit(1); };
const ok = m => console.log(`✓ ${m}`);

// 1. app + n8n reachable
const stats = await api('/api/stats');
ok(`app up (${stats.open_projects} open roles)`);
const ops = await api('/api/ops/workflows');
if (ops.n8n !== 'up') fail(`n8n not reachable: ${ops.error}`);
const active = ops.workflows.filter(w => w.active && w.name.startsWith('talentflow/')).length;
if (active < 4) fail(`expected 4 active talentflow workflows, found ${active}`);
ok(`n8n up, ${active} talentflow workflows active`);

// 2. submit an application straight at the intake webhook
const base = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '');
const wh = await fetch(`${base}/webhook/talentflow-intake`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'E2E Probe', email: EMAIL,
    cv_text: 'E2E probe engineer. 6 years experience with Python, Machine Learning, Distributed Systems and Kubernetes at scale. Led data engineering work on BigQuery.',
  }),
});
if (!wh.ok) fail(`intake webhook HTTP ${wh.status}`);
ok('application accepted by intake webhook');

// 3. poll until the pipeline has parsed + scored + opened review (LLM takes seconds)
let cand = null;
for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 2000));
  const list = await api('/api/candidates');
  cand = list.find(c => c.email === EMAIL);
  if (cand && cand.status === 'in_review') break;
}
if (!cand) fail('candidate never appeared');
if (cand.status !== 'in_review') fail(`candidate stuck in '${cand.status}' after 60s`);
ok(`pipeline completed: parsed (${cand.level} ${cand.role_category}), scored (top ${cand.top_score}), in_review`);

// 4. profile must be catalog-valid and matches present
const detail = await api(`/api/candidates/${cand.id}`);
if (!detail.matches.length) fail('no matches stored');
if (!detail.review || detail.review.status !== 'open') fail('review task not open');
if (!detail.review.resume_url) fail('review task has no n8n resume URL');
ok(`${detail.matches.length} matches, review gate open with resume URL`);

// 5. reject via the review gate — must resume the paused n8n execution
const dec = await api(`/api/review-tasks/${detail.review.id}/decision`, {
  method: 'POST', body: JSON.stringify({ decision: 'reject', decided_by: 'e2e' }),
});
if (!dec.n8n_resumed) fail(`decision recorded but n8n resume failed: ${dec.n8n_detail}`);
ok(`decision resumed the paused n8n execution (${dec.n8n_detail})`);

// 6. resumed workflow logs the outcome
let outcome = null;
for (let i = 0; i < 10; i++) {
  await new Promise(r => setTimeout(r, 1500));
  const d2 = await api(`/api/candidates/${cand.id}`);
  outcome = d2.outcomes.find(o => o.kind === 'rejected');
  if (outcome) break;
}
if (!outcome) fail('resumed workflow never logged the outcome');
ok('resumed workflow logged the funnel outcome');

console.log('\nE2E PASS — intake → extraction → scoring → review gate → resume → outcome');
