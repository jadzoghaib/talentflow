# Workflow specs

## talentflow/intake-candidate

- **Trigger** — `POST /webhook/talentflow-intake` `{name, email, cv_text, personality?, source?}`. Responds 200 immediately; processing is async.
- **Happy path** — validate → register candidate → dedupe check → `extract-profile` (waits) → `match-review` (fire-and-forget: it pauses on the review gate for up to 48h).
- **Validation branch** — missing name / invalid email / cv_text < 40 chars → **dead-letter** with reason. Nothing dropped silently.
- **Failure branches** — app callbacks retry 3× / 2s; app-down after retries = visible execution failure.
- **Idempotency** — dedupe on email; redelivery returns `duplicate=true` → skip branch.
- **Test cases** — malformed application → dead letter; duplicate email → dedupe; personality optional.

## talentflow/extract-profile (sub-workflow)

- **Input** — `{candidate_id}`.
- **Happy path** — fetch candidate + live catalog → Groq extraction (JSON mode, prompt built from the catalog so the LLM cannot invent skills) → parse/validate → store profile.
- **Failure branches** — Groq retry 2× then `continueRegularOutput` → **deterministic keyword heuristic** over cv_text (catalog substrings, years regex, level ladder) so the pipeline still yields a scoreable profile. Store retries 3×.
- **Test cases** — no GROQ_API_KEY (heuristic path, `model=heuristic-fallback`); LLM returns off-catalog skills (dropped + recorded); invalid JSON (caught → heuristic).

## talentflow/match-review (sub-workflow)

- **Input** — `{candidate_id}`.
- **Happy path** — POST `/score` (app runs the vendored TeamMatch engine over 75 open roles, stores top 5 with breakdowns) → fetch summary context → Groq fit summary for the top match (template fallback) → store → open review task carrying `$execution.resumeUrl` → **Wait (webhook resume, 48h limit)** → decision or SLA breach → log funnel outcome.
- **Human gate** — recruiter advances (with chosen role) or rejects in the UI; the app updates the ontology and resumes the execution. Timeout → outcome `escalated` with `decided_by=sla-timeout`.
- **Failure branches** — every call retries; Groq failures degrade to template summaries.
- **Test cases** — advance resumes + logs `advanced`; reject logs `rejected`; zero strong matches still opens review (recruiter sees weak scores, decides).

## talentflow/weekly-calibration

- **Triggers** — schedule (Mon 08:00) **and** on-demand webhook `talentflow-calibration-now` (multi-trigger pattern; the UI's "Run calibration now" button).
- **Happy path** — fetch `/api/calibration-data` → compute agreement/threshold/catalog signals → store report.
- **Signals** — % of advanced candidates with a strong match; advanced-but-weak (recall pressure); rejected-but-strong (over-confidence); dropped-skill tally (catalog gaps).
- **Test cases** — empty funnel (report renders with zeroes); trigger via webhook equals scheduled run.
