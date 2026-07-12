import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, one, run } from './db.ts';

/** Minimal RFC 4180 parser — the projects CSV carries quoted JSON columns. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Seed the projects table from the vendored TeamMatch dataset (idempotent). */
export function seedProjects(): number {
  const existing = one<{ n: number }>('SELECT COUNT(*) AS n FROM projects');
  if (existing && existing.n > 0) return existing.n;
  const rows = parseCsv(readFileSync(join(ROOT, 'data', 'projects.csv'), 'utf-8'));
  const header = rows[0];
  const idx = (name: string) => header.indexOf(name);
  let count = 0;
  for (const r of rows.slice(1)) {
    if (r.length < header.length) continue;
    run(
      `INSERT OR IGNORE INTO projects
       (project_id, title, description, domain, priority, status, required_roles,
        required_skills, duration_weeks, target_start_date)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      r[idx('project_id')], r[idx('title')], r[idx('description')], r[idx('domain')],
      Number(r[idx('priority')]) || 0, r[idx('status')],
      r[idx('required_roles')], r[idx('required_skills')],
      Number(r[idx('duration_weeks')]) || null, r[idx('target_start_date')],
    );
    count++;
  }
  return count;
}
