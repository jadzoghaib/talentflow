# TalentFlow ontology

Object-centric system of record; every derived fact carries provenance
(workflow + n8n execution id). Append-only audit log.

| Object | Key properties | Links | Lifecycle | Written by |
|---|---|---|---|---|
| **Candidate** | email (dedupe key), cv_text, extracted profile (level, role_category, years, domain, catalog-validated skills, Big Five, education), extraction metadata (model, confidence, dropped skills) | → Matches, → ReviewTask, → Outcomes | `received → parsed → scored → in_review → advanced / rejected` | intake + extract-profile workflows |
| **Project** | TeamMatch pipeline roles (required_roles / required_skills in engine shape) | ← Matches | static (seeded from vendored dataset) | seed |
| **Match** | score (1–10), per-signal breakdown, segment, rank, strong flag, fit_summary_md | Candidate × Project | replaced on re-score | match-review workflow |
| **ReviewTask** | resume_url (n8n Wait node), sla_hours, decision, chosen_project_id, decided_by | ← Candidate | `open → decided / escalated` | match-review + recruiter |
| **Outcome** | kind (advanced / rejected / escalated / profile_corrected), detail, actor | ← Candidate | append-only | resumed workflow + recruiter |
| **Report** | period, body_md, stats | — | append-only | weekly-calibration |
| **DeadLetter** | reason, raw payload | — | terminal | intake validation boundary |
| **Event** | kind, object, actor, workflow, execution_id | any | append-only | every mutation |

## Decisions worth defending

- **Candidates are scored as cold-start Employees.** The conversion
  (`server/engine.ts`) maps a candidate onto the engine's `Employee` shape with
  empty history and no MF affinity — so the collaborative signal takes its
  neutral prior and `usedMF=false`, exactly the engine's designed fallback.
  Tenure approximates `past_projects_count` so segment routing
  (exploration / balanced / exploitation) stays meaningful.
- **Skills are catalog-validated at the boundary.** The scorer is exact-match;
  any skill outside the 20-item catalog would silently score zero. Off-catalog
  extractions are dropped and *recorded* — the drop tally feeds the calibration
  report as "catalog gaps".
- **`severity` of extraction is untrusted.** Extraction confidence is stored
  but decisions rest with the recruiter; profile corrections are first-class
  outcomes (`profile_corrected`) usable as extractor training signal.
- **One review task per candidate, one Wait node per intake.** The recruiter
  decides once per application; the SLA timeout (48h) escalates rather than
  silently expiring.
