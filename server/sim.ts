/** Demo personas fired at the n8n intake webhook — the app never shortcuts the
 * pipeline. Includes a malformed application (dead-letter demo); re-sending any
 * persona demonstrates idempotent intake (dedupe on email). */
const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/$/, '');
const WEBHOOK = `${BASE}/webhook/talentflow-intake`;

export const PERSONAS: Record<string, { note: string; payload: Record<string, unknown> }> = {
  ml_researcher: {
    note: 'Strong AI Platform fit — senior ML profile',
    payload: {
      name: 'Dr. Amara Chen', email: 'amara.chen@example.com', source: 'simulated',
      personality: { openness: 5, conscientiousness: 4, extraversion: 3, agreeableness: 4, neuroticism: 2 },
      cv_text: `Amara Chen — Senior Machine Learning Engineer. PhD Computer Science, ETH Zurich (2018). 8 years experience building large-scale ML systems. At DeepStream Labs (2019-2024) I led a team of 6 shipping recommendation models on TensorFlow and PyTorch serving 40M users; built feature pipelines on BigQuery and Python-based data engineering stacks processing 2TB/day; designed distributed training infrastructure on Kubernetes across 3 regions. Previously at Voxel AI (2016-2019) as ML engineer: productionized transformer models, owned model-serving latency (p99 under 120ms). Deep expertise: Python (expert), Machine Learning (expert), TensorFlow/PyTorch (expert), Data Engineering (advanced), Distributed Systems (advanced), BigQuery (advanced). Publications at NeurIPS and KDD. Comfortable leading teams and mentoring; seeking staff-level IC or tech-lead roles in AI platform work.`,
    },
  },
  cloud_sre: {
    note: 'Cloud / Infra fit — mid-senior SRE',
    payload: {
      name: 'Tomas Lindqvist', email: 'tomas.lindqvist@example.com', source: 'simulated',
      personality: { openness: 3, conscientiousness: 5, extraversion: 2, agreeableness: 4, neuroticism: 2 },
      cv_text: `Tomas Lindqvist — Site Reliability Engineer, 6 years experience. MS Computer Engineering, KTH Stockholm. At NordicPay (2021-2026): ran a 200-node Kubernetes fleet on GCP, owned SLOs and the observability stack (Prometheus, Grafana, OpenTelemetry); wrote Go operators and controllers; cut infra spend 31% via autoscaling and spot strategies; led incident response for a payments platform doing 2k TPS. Before that, platform engineer at Hemnet: Terraform, Cloud (GCP/AWS), CI/CD, on-call. Core skills: Kubernetes (expert), Cloud GCP/AWS (expert), SRE/Observability (expert), Go (advanced), Distributed Systems (advanced), Security (working). Looking for senior infrastructure or reliability roles.`,
    },
  },
  android_dev: {
    note: 'Android fit — mid-level mobile engineer',
    payload: {
      name: 'Priya Raghavan', email: 'priya.raghavan@example.com', source: 'simulated',
      personality: { openness: 4, conscientiousness: 4, extraversion: 4, agreeableness: 5, neuroticism: 3 },
      cv_text: `Priya Raghavan — Android Engineer, 4 years. BS Computer Science, University of Waterloo. At Swiggo (2022-2026) built and maintained an Android app with 5M MAU: Kotlin and Java, Jetpack Compose migration, offline-first sync, performance work that cut cold-start 38%; collaborated with backend teams on API design (REST, gRPC). Earlier: junior Android dev at a fintech startup — payments flows, security hardening, Play Store release management. Skills: Android (expert), Java (advanced), JavaScript/TypeScript (working), Performance Optimization (advanced), Frontend (working), Security (working), Backend APIs (working). Interested in mid-to-senior Android roles with product impact.`,
    },
  },
  generalist_junior: {
    note: 'Ambiguous junior profile — exercises the weak-match/review path',
    payload: {
      name: 'Sam Okafor', email: 'sam.okafor@example.com', source: 'simulated',
      cv_text: `Sam Okafor — Software Developer, 1.5 years experience. BS Math, self-taught programmer. Built internal tools at a logistics company: Python scripts for data cleanup, some SQL dashboards, a small React page for warehouse tracking. Familiar with Python (working), Databases (basic), Frontend (basic), JavaScript/TypeScript (basic). Quick learner, strong analytical background from mathematics degree, looking for a junior engineering role to grow in.`,
    },
  },
  malformed: {
    note: 'Missing CV text — exercises the dead-letter validation branch',
    payload: { name: 'No Resume Attached', email: 'broken@example.com', source: 'simulated' },
  },
};

export async function firePersona(name: string): Promise<Record<string, unknown>> {
  const persona = PERSONAS[name];
  if (!persona) return { error: `unknown persona '${name}'`, available: Object.keys(PERSONAS) };
  try {
    const r = await fetch(WEBHOOK, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(persona.payload), signal: AbortSignal.timeout(20000),
    });
    return { persona: name, note: persona.note, webhook: WEBHOOK, status: r.status };
  } catch (e) {
    return { persona: name, error: (e as Error).message, webhook: WEBHOOK };
  }
}
