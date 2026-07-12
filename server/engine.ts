/** Bridge between TalentFlow candidates and the vendored TeamMatch engine.
 *
 * A candidate is scored by the *identical* code path TeamMatch uses for
 * internal mobility. External candidates are cold-start by construction:
 * empty history -> the collaborative signal falls back to its neutral prior,
 * no MF row -> usedMF=false. Everything else (skill match against the shared
 * catalog, Big Five fit, level/role fit, segment routing) applies unchanged.
 */
import { computeMatchScore } from '../vendor/teammatch/scorer.ts';
import type { Employee, Project, MatchScore } from '../vendor/teammatch/types.ts';
import { q } from './db.ts';

const MATCH_THRESHOLD = 6.0;   // "strong match" line on the engine's 1-10 scale
const TOP_N = 5;

export interface CandidateRow {
  id: number; name: string; level: string | null; role_category: string | null;
  years_experience: number | null; primary_domain: string | null;
  skills: string | null; personality: string | null; education: string | null;
}

function toEmployee(c: CandidateRow): Employee {
  // Columns hold JSON strings; "null" parses to null, so guard with || {}.
  const p = (c.personality && JSON.parse(c.personality)) || {};
  const edu = (c.education && JSON.parse(c.education)) || null;
  const years = c.years_experience ?? 2;
  return {
    employee_id: `CAND-${c.id}`,
    name: c.name,
    level: c.level || 'L3',
    role_category: c.role_category || 'Junior',
    years_experience: years,
    primary_domain: c.primary_domain && c.primary_domain !== 'Undecided' ? c.primary_domain : null,
    skills: c.skills ? JSON.parse(c.skills) : [],
    tech_tags: [],
    personality_openness: p.openness ?? 3,
    personality_conscientiousness: p.conscientiousness ?? 3,
    personality_extraversion: p.extraversion ?? 3,
    personality_agreeableness: p.agreeableness ?? 3,
    personality_neuroticism: p.neuroticism ?? 3,
    education: edu || { degree: 'BS', field: 'Computer Science', university: 'Other Top School' },
    previous_companies: [],
    // External hire: no internal project history. Approximate track record from
    // tenure so segment routing (exploration vs exploitation) stays meaningful.
    past_projects_count: Math.max(0, Math.round(years / 2)),
    avg_past_performance: 0,
    primary_location: 'EMEA', timezone_offset: 1, can_work_across_timezones: true,
    current_staffed: false, available_from: new Date().toISOString().slice(0, 10),
    diversity_group: 'A',
  };
}

function toProject(row: Record<string, unknown>): Project {
  return {
    project_id: row.project_id as string,
    title: row.title as string,
    description: (row.description as string) || '',
    domain: row.domain as string,
    priority: (row.priority as number) || 3,
    required_team_size_min: 1, required_team_size_max: 99, required_team_size_target: 1,
    required_roles: JSON.parse(row.required_roles as string),
    required_skills: JSON.parse(row.required_skills as string),
    tech_requirements: [],
    duration_weeks: (row.duration_weeks as number) || 12,
    target_start_date: (row.target_start_date as string) || '',
    status: row.status as string,
  };
}

export interface ScoredMatch extends MatchScore {
  project_title: string; project_domain: string; rank: number; strong: boolean;
}

/** Score a candidate against every open (pipeline) project; return top N. */
export function scoreCandidate(c: CandidateRow): ScoredMatch[] {
  const employee = toEmployee(c);
  const projects = q("SELECT * FROM projects WHERE status = 'pipeline'").map(toProject);
  const scored = projects
    .map(p => ({ p, m: computeMatchScore(employee, p, [] /* no history: cold start */) }))
    .sort((a, b) => b.m.score - a.m.score)
    .slice(0, TOP_N);
  return scored.map(({ p, m }, i) => ({
    ...m, project_title: p.title, project_domain: p.domain,
    rank: i + 1, strong: m.score >= MATCH_THRESHOLD,
  }));
}
