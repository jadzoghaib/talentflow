/** Runs the app in memory, with n8n switched off, plus the no-AI extraction
 * code taken straight from the workflow file. `npm test` */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.TALENTFLOW_DB = ':memory:';
process.env.TALENTFLOW_PORT = '8299';
process.env.TALENTFLOW_API_TOKEN = 'test-token';
process.env.TALENTFLOW_UI_PASSWORD = 'pässword:1';
process.env.N8N_BASE_URL = 'http://127.0.0.1:9';
await import('../server/main.ts');
const { SKILLS_CATALOG, EMPLOYEE_DOMAINS } = await import('../vendor/teammatch/catalog.ts');

const APP = 'http://127.0.0.1:8299';
const basic = (pw: string) => 'Basic ' + Buffer.from(`me:${pw}`).toString('base64');
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { 'x-talentflow-token': 'test-token' }) {
  const r = await fetch(APP + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data: any = text; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data };
}
let n = 0;
async function candidate(profile: object = {}) {
  const email = `Person${++n}@Example.com`;
  const { data } = await call('POST', '/api/candidates', { name: 'Zoë Test', email, cv_text: 'x', personality: { openness: 5 } });
  const id = data.candidate.id;
  await call('POST', `/api/candidates/${id}/profile`, { level: 'L5', role_category: 'Senior', primary_domain: 'Cloud', years_experience: 6, skills: [{ skill: 'Go', proficiency: 4 }], ...profile });
  await call('POST', `/api/candidates/${id}/score`, {});
  return { id, email };
}
const review = async (id: number, extra = {}) => (await call('POST', '/api/review-tasks', { candidate_id: id, ...extra })).data.id;
const get = async (id: number) => (await call('GET', `/api/candidates/${id}`)).data;

test('strange addresses get an answer and leave the server running', async () => {
  for (const [path, status] of [['/api/candidates/%ZZ', 400], ['/static/', 404], ['//', 404], ['/static/%2e%2e%2f%2e%2e%2fpackage.json', 404], ['/static/..%2f.env.example', 404], ['/static/app.js', 200], ['/', 200]] as const) {
    assert.equal((await call('GET', path)).status, status, path);
  }
  const broken = await call('POST', '/api/candidates', { name: { a: 1 }, email: 'a@b.co', cv_text: 'x' });
  assert.equal(broken.status, 500);
  assert.deepEqual(broken.data, { error: 'internal error' });
  assert.equal((await call('GET', '/api/stats')).status, 200);
});

test('recruiter pages ask for the password, callbacks for the token', async () => {
  assert.equal((await call('GET', '/api/candidates', undefined, {})).status, 401);
  assert.equal((await call('GET', '/', undefined, {})).status, 401);
  assert.equal((await call('GET', '/api/candidates', undefined, { authorization: basic('wrong') })).status, 401);
  assert.equal((await call('GET', '/api/candidates', undefined, { authorization: basic('pässword:1') })).status, 200);
  assert.equal((await call('GET', '/api/catalog', undefined, { authorization: basic('pässword:1') })).status, 401);
});

test('the same email in other capitals is a duplicate', async () => {
  const c = await candidate();
  const again = await call('POST', '/api/candidates', { name: 'Zoë', email: ` ${c.email.toLowerCase()} `, cv_text: 'x' });
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.candidate.id, c.id);
});

test('0 years and the personality are kept', async () => {
  const c = (await get((await candidate({ years_experience: 0 })).id)).candidate;
  assert.equal(c.years_experience, 0);
  assert.equal(c.personality.openness, 5);
  assert.equal((await get((await candidate({ years_experience: 'unknown' })).id)).candidate.years_experience, null);
});

test('a decision after the 48 h escalation is accepted and logged once', async () => {
  const { id } = await candidate();
  const task = await review(id, { resume_url: 'http://127.0.0.1:9/wait' });
  await call('POST', '/api/outcomes', { candidate_id: id, kind: 'escalated' });
  assert.equal((await get(id)).review.status, 'escalated');
  assert.equal((await call('POST', `/api/review-tasks/${task}/decision`, { decision: 'advance' })).status, 200);
  assert.equal((await call('POST', `/api/review-tasks/${task}/decision`, { decision: 'reject' })).status, 409);
  const after = await get(id);
  assert.equal(after.candidate.status, 'advanced');
  assert.deepEqual(after.outcomes.map((o: any) => o.kind), ['escalated', 'advanced']);
});

test('when n8n is down the app logs the outcome, and a late timeout changes nothing', async () => {
  const { id } = await candidate();
  const task = await review(id, { resume_url: 'http://127.0.0.1:9/wait' });
  assert.equal((await call('POST', `/api/review-tasks/${task}/decision`, { decision: 'reject' })).data.n8n_resumed, false);
  await call('POST', '/api/outcomes', { candidate_id: id, kind: 'escalated' });
  await call('POST', '/api/outcomes', { candidate_id: id, kind: 'rejected' });
  const after = await get(id);
  assert.deepEqual(after.outcomes.map((o: any) => o.kind), ['rejected']);
  await call('POST', `/api/candidates/${id}/score`, {});
  assert.equal((await get(id)).candidate.status, 'rejected');
});

test('correcting a profile scores the candidate again', async () => {
  const { id } = await candidate();
  const before = (await get(id)).matches.map((m: any) => m.score);
  const skills = ['Machine Learning', 'TensorFlow/PyTorch', 'Python', 'Data Engineering'].map(skill => ({ skill, proficiency: 5 }));
  assert.equal((await call('POST', `/api/candidates/${id}/correct-profile`, { skills, level: 'L6' })).status, 200);
  const after = await get(id);
  assert.notDeepEqual(after.matches.map((m: any) => m.score), before);
  assert.equal(after.candidate.level, 'L6');
  assert.equal((await call('POST', `/api/candidates/${id}/correct-profile`, { skills: [{ skill: 'Pyton' }] })).status, 422);
  assert.equal((await call('POST', `/api/candidates/${id}/correct-profile`, { level: 'boss' })).status, 422);
});

// ---------- extraction without AI ----------
const workflow = JSON.parse(readFileSync(join(import.meta.dirname, '../n8n/workflows/talentflow-extract-profile.json'), 'utf8'));
const code = workflow.nodes.find((x: any) => x.name === 'Parse profile (LLM or heuristic)').parameters.jsCode;
function extract(cv_text: string) {
  const nodes: Record<string, unknown> = { 'Fetch candidate': { candidate: { id: 1, cv_text } }, 'Fetch skill catalog': { skills: SKILLS_CATALOG, domains: EMPLOYEE_DOMAINS } };
  const $ = (name: string) => ({ first: () => ({ json: nodes[name] }) });
  const p = new Function('$', '$input', '$execution', code)($, { first: () => ({ json: {} }) }, { id: 'x' })[0].json;
  return { ...p, skills: p.skills.map((s: any) => s.skill).sort() };
}

test('skills are found as whole words', () => {
  assert.deepEqual(extract('Good goals at Google. JavaScript developer. Go to market.').skills, ['JavaScript/TypeScript']);
  assert.deepEqual(extract('Go, Java, C++ and TypeScript').skills, ['C++', 'Go', 'Java', 'JavaScript/TypeScript']);
  assert.deepEqual(extract('PyTorch models on GCP, Prometheus and Grafana').skills, ['Cloud (GCP/AWS)', 'SRE/Observability', 'TensorFlow/PyTorch']);
});

test('years of experience are not ages or dates', () => {
  const years = (cv: string) => extract(cv).years_experience;
  assert.equal(years('35 years old, 6 years of experience in Java'), 6);
  assert.equal(years('Joined a company founded 20 years ago. Ten years of experience.'), 10);
  assert.equal(years('Software Developer, 1.5 years experience'), 1.5);
  assert.equal(years('Android Engineer, 4 years. BS'), 4);
  assert.equal(years('12+ years building APIs'), 12);
  assert.equal(years('A 35-year-old engineer'), null);
});

test('the domain comes from words that mean it', () => {
  assert.equal(extract('PhD research, leads a team of researchers').primary_domain, 'Undecided');
  assert.equal(extract('Kotlin on Android. Android app with 5M users. Some cloud work.').primary_domain, 'Android');
});
