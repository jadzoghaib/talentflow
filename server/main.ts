/** TalentFlow — recruiter copilot. System of record + control surface.
 *
 * n8n owns the funnel pipeline (intake -> profile extraction -> match scoring
 * -> fit summaries -> review gate -> outcome logging -> weekly calibration).
 * This app owns the ontology (candidates, projects, matches, review tasks,
 * outcomes) and the governed recruiter actions. Every pipeline callback carries
 * workflow + execution_id, stored for the lineage panel.
 *
 * Zero npm dependencies: Node 24 http + node:sqlite + native fetch + TS
 * type-stripping. `node server/main.ts` just runs.
 */
import './env.ts';   // must load .env before anything reads process.env
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join, extname, sep } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { q, one, run, logEvent, inTransaction, ROOT } from './db.ts';
import { seedProjects } from './csv.ts';
import { scoreCandidate, type CandidateRow } from './engine.ts';
import * as n8n from './n8n.ts';
import { firePersona, PERSONAS } from './sim.ts';
import { SKILLS_CATALOG, EMPLOYEE_DOMAINS, LEVELS, EMPLOYEE_ROLES } from '../vendor/teammatch/catalog.ts';

const PORT = Number(process.env.TALENTFLOW_PORT || 8200);
const DEFAULT_TOKEN = 'change-me-shared-secret';
const TOKEN = process.env.TALENTFLOW_API_TOKEN || DEFAULT_TOKEN;
// Optional. When set, the recruiter pages and API ask for it (any user name).
const UI_PASSWORD = process.env.TALENTFLOW_UI_PASSWORD || '';
const STRONG_THRESHOLD = 6.0;

seedProjects();

// ---------- helpers ----------
type Handler = (req: ReqCtx, res: ServerResponse) => void | Promise<void>;
interface ReqCtx { method: string; path: string; query: URLSearchParams; body: any; params: Record<string, string>; headers: IncomingMessage['headers']; }

const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler; guarded: boolean }> = [];
function route(method: string, path: string, handler: Handler, guarded = false) {
  const keys: string[] = [];
  const pattern = new RegExp('^' + path.replace(/:[^/]+/g, m => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, pattern, keys, handler, guarded });
}

function json(res: ServerResponse, code: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function prov(b: any): [string | null, string | null] { return [b?.workflow ?? null, b?.execution_id ?? null]; }

const digest = (s: string) => createHash('sha256').update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const hasToken = (h: IncomingMessage['headers']) => same(String(h['x-talentflow-token'] ?? ''), TOKEN);
function isRecruiter(h: IncomingMessage['headers']): boolean {
  if (!UI_PASSWORD || hasToken(h)) return true;
  const [scheme, value] = String(h.authorization ?? '').split(' ');
  if (scheme !== 'Basic' || !value) return false;
  const text = Buffer.from(value, 'base64').toString('utf8');
  return same(text.slice(text.indexOf(':') + 1), UI_PASSWORD);
}

/** A number, or null when it is missing or not a number. 0 stays 0. */
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Keep the skills the scorer knows; report the rest. */
function cleanSkills(raw: unknown): { valid: Array<{ skill: string; proficiency: number }>; dropped: string[] } {
  const valid: Array<{ skill: string; proficiency: number }> = [];
  const dropped: string[] = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    const skill = typeof s === 'string' ? s : s?.skill;
    if (!skill) continue;
    if (!(SKILLS_CATALOG as readonly string[]).includes(skill)) dropped.push(String(skill));
    else if (!valid.some(v => v.skill === skill)) {
      valid.push({ skill, proficiency: Math.max(1, Math.min(5, num(s?.proficiency) ?? 3)) });
    }
  }
  return { valid, dropped };
}

/** Score a candidate against the open roles and replace the stored matches. */
function rescore(id: number) {
  const matches = scoreCandidate(one<CandidateRow>('SELECT * FROM candidates WHERE id = ?', id)!);
  inTransaction(() => {
    run('DELETE FROM matches WHERE candidate_id = ?', id);
    for (const m of matches) {
      run(`INSERT INTO matches (candidate_id, project_id, score, breakdown, segment, rank, strong)
           VALUES (?,?,?,?,?,?,?)`,
        id, m.project_id, m.score, JSON.stringify(m.breakdown), m.segment, m.rank, m.strong ? 1 : 0);
    }
  });
  return matches;
}

// ---------- static ----------
const MIME: Record<string, string> = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
function serveStatic(res: ServerResponse, file: string) {
  const base = join(ROOT, 'static') + sep;
  const path = join(base, file);
  if (!path.startsWith(base) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
    json(res, 404, { error: 'not found' }); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'text/plain', 'Cache-Control': 'no-store' });
  res.end(readFileSync(path));
}

// =====================================================================
// Pipeline callbacks (n8n -> app), token-guarded
// =====================================================================

route('POST', '/api/candidates', (req, res) => {
  const b = req.body || {};
  if (!b.email || !b.name || !b.cv_text) { json(res, 422, { error: 'missing name/email/cv_text' }); return; }
  const [wf, ex] = prov(b);
  const email = String(b.email).trim();
  const existing = one<CandidateRow & { status: string }>('SELECT * FROM candidates WHERE lower(email) = lower(?)', email);
  if (existing) {
    logEvent('candidate.duplicate_intake', 'candidate', existing.id, 'n8n', { email }, wf, ex);
    json(res, 200, { candidate: existing, duplicate: true });
    return;
  }
  const id = run(
    'INSERT INTO candidates (email, name, cv_text, source, personality, intake_workflow, intake_execution_id) VALUES (?,?,?,?,?,?,?)',
    email, b.name, b.cv_text, b.source || 'form', b.personality ? JSON.stringify(b.personality) : null, wf, ex);
  logEvent('candidate.received', 'candidate', id, 'n8n', { name: b.name, source: b.source }, wf, ex);
  json(res, 201, { candidate: one('SELECT * FROM candidates WHERE id = ?', id), duplicate: false });
}, true);

route('POST', '/api/dead-letters', (req, res) => {
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const id = run('INSERT INTO dead_letters (reason, raw, workflow, execution_id) VALUES (?,?,?,?)',
    b.reason || 'unspecified', JSON.stringify(b.raw ?? null), wf, ex);
  logEvent('candidate.rejected_intake', 'dead_letter', id, 'n8n', { reason: b.reason }, wf, ex);
  json(res, 201, { id });
}, true);

// Vocabulary the extraction LLM must map into (keeps candidates and projects in
// the same skill namespace the exact-match scorer requires).
route('GET', '/api/catalog', (_req, res) => {
  json(res, 200, { skills: SKILLS_CATALOG, domains: EMPLOYEE_DOMAINS, levels: LEVELS, roles: EMPLOYEE_ROLES });
}, true);

route('POST', '/api/candidates/:id/profile', (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const cand = one('SELECT id FROM candidates WHERE id = ?', id);
  if (!cand) { json(res, 404, { error: 'unknown candidate' }); return; }

  // Validate extracted skills against the catalog; drop unknowns (record them).
  const { valid, dropped } = cleanSkills(b.skills);
  const level = (LEVELS as readonly string[]).includes(b.level) ? b.level : 'L3';
  const role = (EMPLOYEE_ROLES as readonly string[]).includes(b.role_category) ? b.role_category : 'Junior';
  const domain = (EMPLOYEE_DOMAINS as readonly string[]).includes(b.primary_domain) ? b.primary_domain : 'Undecided';
  const extraction = { model: b.model || 'unknown', confidence: b.confidence ?? null, dropped_skills: dropped };

  run(`UPDATE candidates SET level=?, role_category=?, years_experience=?, primary_domain=?,
        skills=?, personality=COALESCE(?, personality), education=?, extraction=?,
        status=CASE WHEN status='received' THEN 'parsed' ELSE status END,
        updated_at=datetime('now'), profile_execution_id=? WHERE id=?`,
    level, role, num(b.years_experience), domain,
    JSON.stringify(valid), b.personality ? JSON.stringify(b.personality) : null,
    JSON.stringify(b.education || null), JSON.stringify(extraction), ex, id);
  logEvent('candidate.profile_extracted', 'candidate', id, 'n8n',
    { level, role, skills: valid.length, dropped }, wf, ex);
  json(res, 200, { candidate: one('SELECT * FROM candidates WHERE id = ?', id) });
}, true);

route('POST', '/api/candidates/:id/score', (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const cand = one<CandidateRow>('SELECT * FROM candidates WHERE id = ?', id);
  if (!cand) { json(res, 404, { error: 'unknown candidate' }); return; }
  const matches = rescore(id);
  // Scoring again must not undo a review in progress or a recruiter's decision.
  run(`UPDATE candidates SET status=CASE WHEN status IN ('received','parsed') THEN 'scored' ELSE status END,
        score_execution_id=?, updated_at=datetime('now') WHERE id=?`, ex, id);
  const strong = matches.filter(m => m.strong).length;
  logEvent('candidate.scored', 'candidate', id, 'n8n',
    { top: matches[0]?.score, strong_matches: strong, segment: matches[0]?.segment }, wf, ex);
  json(res, 200, {
    candidate_id: id, matches, strong_matches: strong,
    top_project: matches[0] ? { project_id: matches[0].project_id, title: matches[0].project_title, score: matches[0].score } : null,
  });
}, true);

// Context for the fit-summary LLM step: candidate profile + its top matches
// with signal breakdowns.
route('GET', '/api/candidates/:id/summary-context', (req, res) => {
  const id = Number(req.params.id);
  const cand = one<any>('SELECT * FROM candidates WHERE id = ?', id);
  if (!cand) { json(res, 404, { error: 'unknown candidate' }); return; }
  const matches = q<any>(`SELECT m.*, p.title AS project_title, p.domain AS project_domain
    FROM matches m JOIN projects p ON p.project_id = m.project_id
    WHERE m.candidate_id = ? ORDER BY m.rank`, id);
  json(res, 200, {
    candidate_id: id,
    candidate: {
      name: cand.name, level: cand.level, role_category: cand.role_category,
      years_experience: cand.years_experience, primary_domain: cand.primary_domain,
      skills: cand.skills ? JSON.parse(cand.skills) : [],
    },
    matches: matches.map(m => ({
      project_id: m.project_id, title: m.project_title, domain: m.project_domain,
      score: m.score, rank: m.rank, strong: !!m.strong,
      breakdown: JSON.parse(m.breakdown), segment: m.segment,
    })),
    strong_threshold: STRONG_THRESHOLD,
  });
}, true);

route('POST', '/api/matches/:candidateId/:projectId/summary', (req, res) => {
  const cid = Number(req.params.candidateId);
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const m = one('SELECT id FROM matches WHERE candidate_id = ? AND project_id = ?', cid, req.params.projectId);
  if (!m) { json(res, 404, { error: 'unknown match' }); return; }
  run("UPDATE matches SET fit_summary_md=?, summary_model=?, summary_execution_id=? WHERE candidate_id=? AND project_id=?",
    b.fit_summary_md || '', b.model || null, ex, cid, req.params.projectId);
  logEvent('match.summary_generated', 'candidate', cid, 'n8n', { project: req.params.projectId, model: b.model }, wf, ex);
  json(res, 200, { ok: true });
}, true);

route('POST', '/api/review-tasks', (req, res) => {
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const cid = Number(b.candidate_id);
  if (!one('SELECT id FROM candidates WHERE id = ?', cid)) { json(res, 404, { error: 'unknown candidate' }); return; }
  const id = run(`INSERT INTO review_tasks (candidate_id, resume_url, sla_hours, workflow, execution_id)
                  VALUES (?,?,?,?,?)`,
    cid, b.resume_url || null, b.sla_hours || 48, wf, ex);
  run("UPDATE candidates SET status='in_review', updated_at=datetime('now') WHERE id=?", cid);
  logEvent('review.opened', 'review_task', id, 'n8n', { candidate_id: cid }, wf, ex);
  json(res, 201, one('SELECT * FROM review_tasks WHERE id = ?', id));
}, true);

route('POST', '/api/outcomes', (req, res) => {
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const cid = Number(b.candidate_id);
  if (!one('SELECT id FROM candidates WHERE id = ?', cid)) { json(res, 404, { error: 'unknown candidate' }); return; }
  if (!b.kind) { json(res, 422, { error: 'missing kind' }); return; }
  const last = one<any>('SELECT * FROM review_tasks WHERE candidate_id = ? ORDER BY id DESC LIMIT 1', cid);
  if (last?.status === 'decided') {
    // The app already has this decision: either it logged the outcome itself
    // because n8n could not be reached, or n8n is only now reporting a timeout.
    const logged = one<{ id: number }>('SELECT id FROM outcomes WHERE candidate_id = ? AND kind = ? AND at >= ?', cid, b.kind, last.decided_at);
    if (b.kind === 'escalated' || logged) { json(res, 200, { id: logged?.id ?? null, skipped: 'already decided' }); return; }
  }
  const id = run('INSERT INTO outcomes (candidate_id, kind, detail, actor) VALUES (?,?,?,?)',
    cid, b.kind, JSON.stringify(b.detail ?? null), b.actor || 'n8n');
  // SLA breach: the workflow's Wait timed out with no decision. Show it on
  // the review task itself, not just the outcome log.
  if (b.kind === 'escalated') {
    run("UPDATE review_tasks SET status='escalated' WHERE candidate_id = ? AND status = 'open'", cid);
  }
  logEvent(`outcome.${b.kind}`, 'candidate', cid, b.actor || 'n8n', b.detail, wf, ex);
  json(res, 201, { id });
}, true);

route('POST', '/api/reports', (req, res) => {
  const b = req.body || {};
  const [wf, ex] = prov(b);
  const id = run('INSERT INTO reports (period, body_md, stats, workflow, execution_id) VALUES (?,?,?,?,?)',
    b.period || 'weekly', b.body_md || '', JSON.stringify(b.stats ?? null), wf, ex);
  logEvent('report.generated', 'report', id, 'n8n', { period: b.period }, wf, ex);
  json(res, 201, { id });
}, true);

// Aggregate funnel data for the weekly calibration workflow.
route('GET', '/api/calibration-data', (_req, res) => {
  const funnel = q(`SELECT status, COUNT(*) AS n FROM candidates GROUP BY status`);
  const outcomes = q(`SELECT kind, COUNT(*) AS n FROM outcomes GROUP BY kind`);
  // Advanced candidates vs the engine's own strong-match call — the honest
  // signal for whether the threshold is well-placed.
  const advanced = q<any>(`
    SELECT c.id, c.name,
      (SELECT MAX(score) FROM matches WHERE candidate_id = c.id) AS top_score,
      (SELECT COUNT(*) FROM matches WHERE candidate_id = c.id AND strong = 1) AS strong_matches,
      (SELECT chosen_project_id FROM review_tasks WHERE candidate_id = c.id AND decision='advance' LIMIT 1) AS chosen_project
    FROM candidates c WHERE c.status = 'advanced'`);
  const rejected = q<any>(`
    SELECT c.id, c.name, (SELECT MAX(score) FROM matches WHERE candidate_id = c.id) AS top_score
    FROM candidates c WHERE c.status = 'rejected'`);
  const dropped = q<any>(`SELECT extraction FROM candidates WHERE extraction IS NOT NULL`);
  const droppedSkills: Record<string, number> = {};
  for (const r of dropped) {
    try { for (const s of (JSON.parse(r.extraction).dropped_skills || [])) droppedSkills[s] = (droppedSkills[s] || 0) + 1; } catch {}
  }
  json(res, 200, { funnel, outcomes, advanced, rejected, strong_threshold: STRONG_THRESHOLD, dropped_skills: droppedSkills });
}, true);

// =====================================================================
// Recruiter surface (UI -> app)
// =====================================================================

route('GET', '/api/candidates', (req, res) => {
  const status = req.query.get('status');
  const rows = q<any>(`
    SELECT c.*,
      (SELECT COUNT(*) FROM matches WHERE candidate_id = c.id AND strong = 1) AS strong_matches,
      (SELECT MAX(score) FROM matches WHERE candidate_id = c.id) AS top_score,
      (SELECT status FROM review_tasks WHERE candidate_id = c.id ORDER BY id DESC LIMIT 1) AS review_status
    FROM candidates c ${status ? 'WHERE c.status = ?' : ''}
    ORDER BY c.created_at DESC LIMIT 200`, ...(status ? [status] : []));
  json(res, 200, rows.map(r => ({ ...r, skills: r.skills ? JSON.parse(r.skills) : [] })));
});

route('GET', '/api/candidates/:id', (req, res) => {
  const id = Number(req.params.id);
  const c = one<any>('SELECT * FROM candidates WHERE id = ?', id);
  if (!c) { json(res, 404, { error: 'unknown candidate' }); return; }
  for (const f of ['skills', 'personality', 'education', 'extraction']) c[f] = c[f] ? JSON.parse(c[f]) : null;
  const matches = q<any>(`SELECT m.*, p.title AS project_title, p.domain AS project_domain, p.priority
    FROM matches m JOIN projects p ON p.project_id = m.project_id
    WHERE m.candidate_id = ? ORDER BY m.rank`, id).map(m => ({ ...m, breakdown: JSON.parse(m.breakdown), strong: !!m.strong }));
  const review = one('SELECT * FROM review_tasks WHERE candidate_id = ? ORDER BY id DESC LIMIT 1', id);
  const outcomes = q('SELECT * FROM outcomes WHERE candidate_id = ? ORDER BY at', id);
  const events = q<any>('SELECT * FROM events WHERE object_type = ? AND object_id = ? ORDER BY at, id', 'candidate', id)
    .map(e => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null }));
  json(res, 200, { candidate: c, matches, review, outcomes, events });
});

route('POST', '/api/review-tasks/:id/decision', async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const task = one<any>('SELECT * FROM review_tasks WHERE id = ?', id);
  if (!task) { json(res, 404, { error: 'unknown review task' }); return; }
  // A late decision still counts: escalated only means the 48 h wait ran out.
  if (task.status === 'decided') { json(res, 409, { error: `task is ${task.status}` }); return; }
  if (!['advance', 'reject'].includes(b.decision)) { json(res, 422, { error: 'decision must be advance|reject' }); return; }
  const actor = b.decided_by || 'recruiter';

  run("UPDATE review_tasks SET status='decided', decision=?, chosen_project_id=?, decided_by=?, decided_at=datetime('now') WHERE id=?",
    b.decision, b.chosen_project_id || null, actor, id);
  run("UPDATE candidates SET status=?, updated_at=datetime('now') WHERE id=?",
    b.decision === 'advance' ? 'advanced' : 'rejected', task.candidate_id);
  logEvent(`review.${b.decision}`, 'candidate', task.candidate_id, actor,
    { chosen_project: b.chosen_project_id, note: b.note });

  let resumed = false, detail = task.status === 'escalated' ? 'the 48 h wait had already ended' : 'no resume_url';
  if (task.resume_url && task.status === 'open') {
    ({ ok: resumed, detail } = await n8n.resumeWait(task.resume_url, {
      review_task_id: id, candidate_id: task.candidate_id, decision: b.decision,
      chosen_project_id: b.chosen_project_id || null, decided_by: actor, note: b.note || null,
    }));
  }
  if (!resumed) {
    // Nothing is waiting in n8n, so the app logs the outcome itself.
    run('INSERT INTO outcomes (candidate_id, kind, detail, actor) VALUES (?,?,?,?)',
      task.candidate_id, b.decision === 'advance' ? 'advanced' : 'rejected',
      JSON.stringify({ chosen_project: b.chosen_project_id || null, decided_by: actor, note: b.note || null }), actor);
    logEvent('review.resume_failed', 'review_task', id, 'app', { detail });
  }
  json(res, 200, { id, decision: b.decision, n8n_resumed: resumed, n8n_detail: detail });
});

route('POST', '/api/candidates/:id/correct-profile', (req, res) => {
  // Recruiter overrides an extracted field — a first-class calibration signal.
  const id = Number(req.params.id);
  const b = req.body || {};
  const c = one<any>('SELECT * FROM candidates WHERE id = ?', id);
  if (!c) { json(res, 404, { error: 'unknown candidate' }); return; }
  const actor = b.actor || 'recruiter';
  // The scorer compares exact names, so a value outside the catalog would
  // silently score zero. Refuse it instead.
  const allowed: Record<string, readonly string[]> = { level: LEVELS, role_category: EMPLOYEE_ROLES, primary_domain: EMPLOYEE_DOMAINS };
  const changes: Record<string, string | number> = {};
  for (const [field, values] of Object.entries(allowed)) {
    if (b[field] == null) continue;
    if (!values.includes(b[field])) { json(res, 422, { error: `${field} must be one of: ${values.join(', ')}` }); return; }
    changes[field] = b[field];
  }
  if (b.years_experience != null) {
    const years = num(b.years_experience);
    if (years === null) { json(res, 422, { error: 'years_experience must be a number, 0 or more' }); return; }
    changes.years_experience = years;
  }
  if (Array.isArray(b.skills)) {
    const { valid, dropped } = cleanSkills(b.skills);
    if (dropped.length) { json(res, 422, { error: `not in the skill catalog: ${dropped.join(', ')}` }); return; }
    changes.skills = JSON.stringify(valid);
  }
  const fields = Object.keys(changes);
  if (!fields.length) { json(res, 422, { error: 'nothing to correct' }); return; }
  run(`UPDATE candidates SET ${fields.map(x => `${x}=?`).join(', ')}, updated_at=datetime('now') WHERE id=?`,
    ...Object.values(changes), id);
  const matches = rescore(id);
  run('INSERT INTO outcomes (candidate_id, kind, detail, actor) VALUES (?,?,?,?)',
    id, 'profile_corrected', JSON.stringify({ fields }), actor);
  logEvent('candidate.profile_corrected', 'candidate', id, actor, { fields, top: matches[0]?.score });
  json(res, 200, { id, corrected: fields, matches });
});

route('GET', '/api/projects', (_req, res) => {
  json(res, 200, q(`SELECT project_id, title, domain, priority, status FROM projects WHERE status='pipeline' ORDER BY priority DESC`));
});
route('GET', '/api/reports', (_req, res) => json(res, 200, q('SELECT * FROM reports ORDER BY created_at DESC LIMIT 30')));
route('GET', '/api/dead-letters', (_req, res) => json(res, 200, q('SELECT * FROM dead_letters ORDER BY received_at DESC LIMIT 100')));
route('GET', '/api/events', (req, res) => {
  const limit = Math.max(1, Math.min(Math.trunc(Number(req.query.get('limit'))) || 120, 400));
  json(res, 200, q<any>('SELECT * FROM events ORDER BY at DESC, id DESC LIMIT ?', limit)
    .map(e => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null })));
});

route('GET', '/api/stats', (_req, res) => {
  const st = (s: string) => (one<{ n: number }>('SELECT COUNT(*) AS n FROM candidates WHERE status = ?', s)?.n) || 0;
  json(res, 200, {
    total: (one<{ n: number }>('SELECT COUNT(*) AS n FROM candidates')?.n) || 0,
    in_review: st('in_review'), advanced: st('advanced'), rejected: st('rejected'),
    scored: st('scored'),
    open_projects: (one<{ n: number }>("SELECT COUNT(*) AS n FROM projects WHERE status='pipeline'")?.n) || 0,
    dead_letters: (one<{ n: number }>('SELECT COUNT(*) AS n FROM dead_letters')?.n) || 0,
  });
});

// ---------- ops / lineage ----------
route('GET', '/api/ops/workflows', async (_req, res) => {
  try { json(res, 200, { n8n: 'up', workflows: await n8n.listWorkflows() }); }
  catch (e) { json(res, 200, { n8n: 'down', error: (e as Error).message, workflows: [] }); }
});
route('GET', '/api/ops/executions', async (req, res) => {
  try { json(res, 200, { n8n: 'up', executions: await n8n.listExecutions(req.query.get('workflow_id') || undefined, 25) }); }
  catch (e) { json(res, 200, { n8n: 'down', error: (e as Error).message, executions: [] }); }
});
route('GET', '/api/ops/executions/:id', async (req, res) => {
  try { json(res, 200, await n8n.getExecution(req.params.id)); }
  catch (e) { json(res, 200, { error: (e as Error).message }); }
});

route('POST', '/api/ops/run-calibration', async (_req, res) => {
  // Fire the calibration workflow's on-demand webhook trigger (companion to
  // its Monday schedule) so reports can be produced during a demo.
  const base = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '');
  try {
    const r = await fetch(`${base}/webhook/talentflow-calibration-now`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(15000),
    });
    json(res, 200, { triggered: r.status < 300, status: r.status });
  } catch (e) { json(res, 200, { triggered: false, error: (e as Error).message }); }
});

// ---------- simulation ----------
route('GET', '/api/personas', (_req, res) =>
  json(res, 200, Object.fromEntries(Object.entries(PERSONAS).map(([k, v]) => [k, { note: v.note }]))));
route('POST', '/api/simulate/:persona', async (req, res) => {
  const r = await firePersona(req.params.persona);
  if (r.error && !r.status) { json(res, 422, r); return; }
  logEvent('simulation.fired', 'persona', null, 'recruiter', { persona: req.params.persona });
  json(res, 200, r);
});

// ---------- server ----------
function readBody(req: IncomingMessage): Promise<any> {
  return new Promise(resolve => {
    let data = '';
    req.setEncoding('utf8');   // a letter can be split over two chunks
    req.on('data', c => (data += c));
    req.on('end', () => { try { resolve((data && JSON.parse(data)) || {}); } catch { resolve({ __parse_error: true, raw: data }); } });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  let url: URL;
  try { url = new URL(`http://localhost${req.url || '/'}`); decodeURIComponent(url.pathname); }
  catch { json(res, 400, { error: 'bad address' }); return; }
  const path = url.pathname;

  const match = routes.map(r => ({ r, m: r.method === req.method ? r.pattern.exec(path) : null })).find(x => x.m);
  if (match?.r.guarded) {
    if (!hasToken(req.headers)) { json(res, 401, { error: 'bad or missing X-TalentFlow-Token' }); return; }
  } else if (!isRecruiter(req.headers)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="TalentFlow", charset="UTF-8"');
    json(res, 401, { error: 'password needed' }); return;
  }
  if (path === '/') { serveStatic(res, 'index.html'); return; }
  if (path.startsWith('/static/')) { serveStatic(res, decodeURIComponent(path.slice(8))); return; }
  if (!match) { json(res, 404, { error: 'not found', path }); return; }

  const params: Record<string, string> = {};
  match.r.keys.forEach((k, i) => (params[k] = decodeURIComponent(match.m![i + 1])));
  const body = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req) : undefined;
  await match.r.handler({ method: req.method!, path, query: url.searchParams, body, params, headers: req.headers }, res);
}

const server = createServer((req, res) => {
  handle(req, res).catch(e => {
    console.error(`${req.method} ${req.url}`, e);   // details stay in the server log
    if (res.headersSent) res.end(); else json(res, 500, { error: 'internal error' });
  });
});

server.listen(PORT, () => {
  console.log(`TalentFlow on http://localhost:${PORT}`);
  if (TOKEN === DEFAULT_TOKEN) console.warn('WARNING: TALENTFLOW_API_TOKEN still has the public example value. Change it in .env.');
  if (!UI_PASSWORD) console.warn('Note: no TALENTFLOW_UI_PASSWORD, so anyone who can reach this port sees the candidates.');
  console.log(`Projects seeded: ${(one<{ n: number }>("SELECT COUNT(*) AS n FROM projects WHERE status='pipeline'")?.n) || 0} pipeline roles`);
});
