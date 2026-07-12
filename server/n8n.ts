/** n8n access: execution metadata for the lineage panel, Wait-node resume for
 * recruiter decisions. Uses global fetch (Node 24). */
const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '');
const KEY = process.env.N8N_API_KEY || '';

async function api(path: string): Promise<unknown> {
  const r = await fetch(`${BASE}/api/v1${path}`, {
    headers: { 'X-N8N-API-KEY': KEY }, signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`n8n API ${path}: HTTP ${r.status}`);
  return r.json();
}

export async function listWorkflows() {
  const j = await api('/workflows?limit=100') as { data: Array<Record<string, unknown>> };
  return j.data.map(w => ({ id: w.id, name: w.name, active: w.active }));
}

export async function listExecutions(workflowId?: string, limit = 30) {
  const params = new URLSearchParams({ limit: String(Math.min(limit, 100)) });
  if (workflowId) params.set('workflowId', workflowId);
  const j = await api(`/executions?${params}`) as { data: Array<Record<string, any>> };
  return j.data.map(e => ({
    id: e.id, workflow_id: e.workflowId, workflow_name: e.workflowData?.name,
    status: e.status, started_at: e.startedAt, stopped_at: e.stoppedAt,
    url: `${BASE}/workflow/${e.workflowId}/executions/${e.id}`,
  }));
}

export async function getExecution(id: string) {
  const e = await api(`/executions/${id}`) as Record<string, any>;
  return {
    id: e.id, workflow_id: e.workflowId, status: e.status,
    started_at: e.startedAt, stopped_at: e.stoppedAt,
    url: `${BASE}/workflow/${e.workflowId}/executions/${e.id}`,
  };
}

/** POST a recruiter decision to a paused Wait node. */
export async function resumeWait(resumeUrl: string, payload: unknown): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await fetch(resumeUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
    });
    return { ok: r.status < 300, detail: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}
