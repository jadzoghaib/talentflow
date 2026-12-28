/* TalentFlow UI — the hiring funnel as linked views.
   Every derived fact (profile, match score, fit summary) links to the n8n
   execution that produced it. */

const $ = (s, e = document) => e.querySelector(s);
const $$ = (s, e = document) => [...e.querySelectorAll(s)];
let activeCandidate = null, activeTab = 'feed';
const execCache = new Map();

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const t = iso => iso ? new Date(iso.includes('Z') || iso.includes('+') ? iso : iso + 'Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
function toast(m, ms = 3500) { const e = document.createElement('div'); e.className = 'toast'; e.textContent = m; document.body.appendChild(e); setTimeout(() => e.remove(), ms); }
function md(src) {
  if (!src) return '';
  return esc(src).replace(/^### (.*)$/gm, '<h3>$1</h3>').replace(/^## (.*)$/gm, '<h3>$1</h3>').replace(/^# (.*)$/gm, '<h3>$1</h3>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^[-*] (.*)$/gm, '<li>$1</li>').replace(/(<li>.*<\/li>\n?)+/g, m => `<ul>${m}</ul>`).replace(/\n{2,}/g, '<br><br>').replace(/\n/g, '<br>');
}

async function refreshStats() {
  try {
    const s = await api('/api/stats');
    $('#stats').innerHTML = `
      <span class="stat"><b>${s.total}</b><span class="lbl">candidates</span></span>
      <span class="stat"><b style="color:var(--weak)">${s.in_review}</b><span class="lbl">in review</span></span>
      <span class="stat"><b style="color:var(--adv)">${s.advanced}</b><span class="lbl">advanced</span></span>
      <span class="stat"><b style="color:var(--reject)">${s.rejected}</b><span class="lbl">rejected</span></span>
      <span class="stat"><b>${s.open_projects}</b><span class="lbl">open roles</span></span>
      <span class="stat"><b>${s.dead_letters}</b><span class="lbl">rejects</span></span>`;
  } catch {}
}
async function refreshN8n() {
  try {
    const w = await api('/api/ops/workflows');
    const up = w.n8n === 'up';
    $('#n8n-dot').className = up ? 'up' : 'down';
    $('#n8n-label').textContent = up ? `n8n · ${w.workflows.filter(x => x.active).length} active workflows` : 'n8n offline';
  } catch { $('#n8n-dot').className = 'down'; }
}
async function loadPersonas() {
  const p = await api('/api/personas');
  $('#persona-select').innerHTML = Object.entries(p).map(([k, v]) => `<option value="${k}" title="${esc(v.note)}">${k}</option>`).join('');
}
$('#fire-btn').onclick = async () => {
  const name = $('#persona-select').value;
  $('#fire-btn').disabled = true;
  try { const r = await api(`/api/simulate/${name}`, { method: 'POST' }); toast(`Application "${name}" → n8n intake webhook`); }
  catch (e) { toast('Failed: ' + e.message); }
  setTimeout(() => $('#fire-btn').disabled = false, 1200);
};

async function refreshQueue() {
  const st = $('#status-filter').value;
  const list = await api('/api/candidates' + (st ? `?status=${st}` : ''));
  const el = $('#queue-list');
  if (!list.length) { el.innerHTML = `<div class="empty">No candidates yet — submit an application.</div>`; return; }
  el.innerHTML = list.map(c => {
    const top = c.top_score;
    const strong = (c.strong_matches || 0) > 0;
    return `<div class="cand-card ${c.id === activeCandidate ? 'active' : ''}" data-id="${c.id}">
      <div class="row1"><span class="name">${esc(c.name)}</span>
        ${top != null ? `<span class="score-badge ${strong ? 'strong' : 'weak'}">${top.toFixed(1)}</span>` : `<span class="chip">…</span>`}</div>
      <div class="subtle">${c.level ? esc(c.level) + ' · ' + esc(c.role_category) : 'parsing…'}${c.primary_domain && c.primary_domain !== 'Undecided' ? ' · ' + esc(c.primary_domain) : ''}</div>
      <div class="meta">
        <span class="chip st-${c.status}">${c.status.replace('_', ' ')}</span>
        ${c.strong_matches ? `<span class="chip" style="color:var(--strong);border-color:var(--strong)">${c.strong_matches} strong</span>` : ''}
      </div></div>`;
  }).join('');
  $$('.cand-card', el).forEach(card => card.onclick = () => { activeCandidate = +card.dataset.id; renderDetail(); refreshQueue(); });
}
$('#status-filter').onchange = refreshQueue;

async function execStatus(id) {
  if (!id) return null;
  if (execCache.has(id)) return execCache.get(id);
  try { const e = await api(`/api/ops/executions/${id}`); if (e && !e.error) { if (['success', 'error', 'canceled'].includes(e.status)) execCache.set(id, e); return e; } } catch {}
  return null;
}
async function renderLineage(c, matches, review, events) {
  const rows = [];
  if (c.intake_execution_id) rows.push(['intake · ' + c.source, 'talentflow/intake-candidate', c.intake_execution_id, c.email]);
  if (c.profile_execution_id) rows.push(['profile extraction', 'talentflow/extract-profile', c.profile_execution_id, (c.extraction && c.extraction.model) || '']);
  if (c.score_execution_id) rows.push(['match scoring', 'talentflow/match-review', c.score_execution_id, matches.length + ' projects']);
  const sumEx = matches.find(m => m.summary_execution_id);
  if (sumEx) rows.push(['fit summary', 'talentflow/match-review', sumEx.summary_execution_id, sumEx.summary_model || '']);
  if (review && review.execution_id) rows.push(['review gate', 'talentflow/match-review', review.execution_id, review.status]);
  const seen = new Set();
  const uniq = rows.filter(r => r[2] && !seen.has(r[2] + r[0]) && seen.add(r[2] + r[0]));
  const html = await Promise.all(uniq.map(async ([stage, wf, ex, extra]) => {
    const e = await execStatus(ex);
    const st = e?.status || 'unknown';
    const link = e?.url ? `<a href="${e.url}" target="_blank">#${ex}</a>` : `#${ex}`;
    return `<div class="lin-row"><span>${esc(stage)}</span><span class="wf">${esc(wf)} <span class="subtle">${esc(extra)}</span></span><span class="st-${st}">${st}</span><span class="mono">${link}</span></div>`;
  }));
  return html.join('') || `<div class="empty">No executions recorded yet.</div>`;
}

const STAGES = ['received', 'parsed', 'scored', 'in_review', 'advanced'];
function stageRail(status) {
  if (status === 'rejected') {
    const idx = 3;
    return `<div class="stages">${STAGES.slice(0, 4).map((s, i) => `<span class="stage ${i < idx ? 'done' : ''}">${s.replace('_', ' ')}</span>`).join('')}<span class="stage reject">rejected</span></div>`;
  }
  const idx = STAGES.indexOf(status);
  return `<div class="stages">${STAGES.map((s, i) => `<span class="stage ${i < idx ? 'done' : i === idx ? 'current' : ''}">${s.replace('_', ' ')}</span>`).join('')}</div>`;
}

async function renderDetail() {
  if (!activeCandidate) return;
  let d; try { d = await api(`/api/candidates/${activeCandidate}`); } catch { return; }
  const c = d.candidate, matches = d.matches, review = d.review;
  const skills = (c.skills || []).map(s => `<span class="skill-pill">${esc(s.skill)} <span class="prof">${s.proficiency}</span></span>`).join('');
  const topSummary = matches.find(m => m.fit_summary_md);

  $('#detail').innerHTML = `
  <div class="dsec" id="d-header">
    <div class="top">
      <h2>${esc(c.name)}</h2>
      <span class="chip st-${c.status}">${c.status.replace('_', ' ')}</span>
      ${c.level ? `<span class="chip">${esc(c.level)} · ${esc(c.role_category)}</span>` : ''}
      ${c.primary_domain && c.primary_domain !== 'Undecided' ? `<span class="chip seg">${esc(c.primary_domain)}</span>` : ''}
      <div class="actions"><a href="mailto:${esc(c.email)}" class="subtle">${esc(c.email)}</a></div>
    </div>
    ${stageRail(c.status)}
    ${c.extraction && c.extraction.dropped_skills && c.extraction.dropped_skills.length ? `<div class="subtle" style="margin-top:8px">⚠ extractor dropped non-catalog skills: ${c.extraction.dropped_skills.map(esc).join(', ')}</div>` : ''}
  </div>

  ${review && review.status !== 'decided' ? `
  <div class="dsec"><h3>Recruiter decision required <span class="chip" style="color:var(--weak);border-color:var(--weak)">SLA ${review.sla_hours}h</span></h3>
    <div class="review-box">
      <div class="subtle">${review.status === 'escalated' ? `No decision was made within ${review.sla_hours} hours, so this review was escalated. You can still decide.` : 'The intake pipeline is paused on an n8n Wait node awaiting your call. Advancing resumes the workflow and logs the outcome.'}</div>
      <div class="review-actions">
        <select id="advance-project">
          <option value="">— pick a role to advance for —</option>
          ${matches.map(m => `<option value="${m.project_id}">${esc(m.project_title)} (${m.score.toFixed(1)}${m.strong ? ' ★' : ''})</option>`).join('')}
        </select>
        <button class="btn ok" id="btn-advance">Advance</button>
        <button class="btn danger" id="btn-reject">Reject</button>
      </div>
    </div></div>` : review ? `
  <div class="dsec"><h3>Review outcome</h3><div class="review-box decided">
    <b style="color:${review.decision === 'advance' ? 'var(--adv)' : 'var(--reject)'}">${(review.decision || 'pending').toUpperCase()}</b>
    ${review.chosen_project_id ? ` → ${esc(review.chosen_project_id)}` : ''} · by ${esc(review.decided_by || '—')} at ${t(review.decided_at)}
  </div></div>` : ''}

  ${topSummary ? `<div class="dsec"><h3>Fit summary <span class="subtle" style="letter-spacing:0;text-transform:none">— generated by pipeline${topSummary.summary_model ? ' (' + esc(topSummary.summary_model) + ')' : ''}</span></h3>
    <div class="summary">${md(topSummary.fit_summary_md)}</div></div>` : ''}

  <div class="dsec"><h3>Top role matches <span class="subtle" style="letter-spacing:0;text-transform:none">— vendored TeamMatch hybrid scorer, cold-start</span></h3>
    <table><tr><th>#</th><th>role</th><th>domain</th><th>skill</th><th>person.</th><th>level</th><th>segment</th><th>score</th></tr>
    ${matches.map(m => `<tr class="matchrow ${m.rank === 1 ? 'top-match' : ''}">
      <td class="mono">${m.rank}</td><td>${esc(m.project_title)}</td><td class="subtle">${esc(m.project_domain)}</td>
      <td>${bar(m.breakdown.skill)}</td><td>${bar(m.breakdown.personality)}</td><td>${bar(m.breakdown.level)}</td>
      <td><span class="chip seg">${m.segment}</span></td>
      <td class="mono" style="color:${m.strong ? 'var(--strong)' : 'var(--weak)'};font-weight:700">${m.score.toFixed(1)}</td></tr>`).join('')}
    </table>
    <div class="subtle" style="margin-top:6px">Cold-start: no internal history or MF row, so the collaborative signal uses its neutral prior — identical to how TeamMatch scores a brand-new hire.</div>
  </div>

  <div class="dsec"><h3>Extracted skills (catalog-validated)</h3>${skills || '<span class="subtle">none extracted</span>'}</div>

  <div class="dsec"><h3>Pipeline lineage <span class="subtle" style="letter-spacing:0;text-transform:none">— every derived fact traces to its n8n execution</span></h3>
    <div id="lineage">loading…</div></div>

  <div class="dsec"><h3>Audit timeline</h3>
    ${d.events.map(e => `<div class="evt"><span class="t">${t(e.at)}</span><span><span class="kind">${e.kind}</span> <span class="actor">${esc(e.actor)}</span></span></div>`).join('')}</div>`;

  if (review && review.status !== 'decided') {
    $('#btn-advance').onclick = () => decide(review.id, 'advance', $('#advance-project').value);
    $('#btn-reject').onclick = () => decide(review.id, 'reject', null);
  }
  renderLineage(c, matches, review, d.events).then(h => { const el = $('#lineage'); if (el) el.innerHTML = h; });
}
function bar(v) { return `<span class="bartrack"><span class="bar" style="width:${Math.round((v || 0) * 46)}px"></span></span>`; }

async function decide(reviewId, decision, projectId) {
  const actor = localStorage.getItem('tf_recruiter') || prompt('Your recruiter handle (audit log):', 'jad') || 'recruiter';
  localStorage.setItem('tf_recruiter', actor);
  if (decision === 'advance' && !projectId) { toast('Pick a role to advance for.'); return; }
  try {
    const r = await api(`/api/review-tasks/${reviewId}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, chosen_project_id: projectId, decided_by: actor }) });
    toast(r.n8n_resumed ? `${decision === 'advance' ? 'Advanced' : 'Rejected'} — n8n workflow resumed (${r.n8n_detail})` : `${decision === 'advance' ? 'Advanced' : 'Rejected'}. The app logged the outcome itself, n8n was not resumed (${r.n8n_detail})`);
  } catch (e) { toast('Failed: ' + e.message); }
  setTimeout(() => { renderDetail(); refreshQueue(); refreshStats(); }, 700);
}

$$('#rail .tab').forEach(b => b.onclick = () => { activeTab = b.dataset.tab; $$('#rail .tab').forEach(x => x.classList.toggle('active', x === b)); renderRail(); });
async function renderRail() {
  const el = $('#rail-body');
  try {
    if (activeTab === 'feed') {
      const evts = await api('/api/events?limit=60');
      el.innerHTML = evts.map(e => `<div class="feed-item"><span class="t">${t(e.at)}</span> <span class="mono" style="color:var(--accent)">${e.kind}</span> <span style="color:var(--weak)">${esc(e.actor)}</span></div>`).join('') || `<div class="empty">Quiet.</div>`;
    } else if (activeTab === 'ops') {
      const [w, ex] = await Promise.all([api('/api/ops/workflows'), api('/api/ops/executions?limit=25')]);
      el.innerHTML = `<div class="feed-item subtle">${w.n8n === 'up' ? 'n8n reachable' : 'n8n OFFLINE'}</div>` +
        w.workflows.map(x => `<div class="feed-item"><span class="mono" style="color:var(--accent)">${esc(x.name)}</span> <span class="chip ${x.active ? 'seg' : ''}">${x.active ? 'active' : 'off'}</span></div>`).join('') +
        `<div class="col-head" style="position:static">Recent executions</div>` +
        (ex.executions || []).map(e => `<div class="feed-item"><span class="t">${t(e.started_at)}</span> <span class="mono">${esc(e.workflow_name || e.workflow_id)}</span> <span class="st-${e.status}">${e.status}</span> <a href="${e.url}" target="_blank">↗</a></div>`).join('');
    } else if (activeTab === 'audit') {
      const evts = await api('/api/events?limit=100');
      el.innerHTML = evts.map(e => `<div class="feed-item"><span class="t">${t(e.at)}</span> <span class="mono" style="color:var(--accent)">${e.kind}</span> <span style="color:var(--weak)">${esc(e.actor)}</span>${e.workflow ? ` <span class="chip">${esc(e.workflow)}</span>` : ''}</div>`).join('');
    } else if (activeTab === 'reports') {
      const rs = await api('/api/reports');
      el.innerHTML = `<div class="feed-item"><button class="btn primary" id="run-cal">Run calibration now</button> <span class="subtle">fires the workflow's on-demand trigger</span></div>` +
        (rs.map(r => `<div class="feed-item"><span class="t">${t(r.created_at)}</span><div class="summary" style="margin-top:6px">${md(r.body_md)}</div></div>`).join('') || `<div class="empty">No calibration reports yet — scheduled Mondays 08:00, or run it now.</div>`);
      $('#run-cal').onclick = async () => { const r = await api('/api/ops/run-calibration', { method: 'POST' }); toast(r.triggered ? 'Calibration workflow triggered' : 'Trigger failed: ' + (r.error || r.status)); setTimeout(renderRail, 4000); };
    } else if (activeTab === 'dead') {
      const dl = await api('/api/dead-letters');
      el.innerHTML = dl.map(x => `<div class="feed-item"><span class="t">${t(x.received_at)}</span> <span class="chip" style="color:var(--reject);border-color:var(--reject)">${esc(x.reason)}</span></div>`).join('') || `<div class="empty">No rejected applications.</div>`;
    }
  } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

loadPersonas(); refreshStats(); refreshN8n(); refreshQueue(); renderRail();
setInterval(refreshStats, 5000); setInterval(refreshN8n, 10000); setInterval(refreshQueue, 4000);
setInterval(() => { if (activeCandidate) renderDetail(); }, 6000); setInterval(renderRail, 7000);
