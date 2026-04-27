# payment-incident-spec

A coding-agent eval task from [ugly-studio](https://github.com/Effective-Nihilists). The `main` branch is the starting state — the same fixture an agent sees on turn 0.

**Kind:** `planning`  •  **Tags:** `planning`, `spec`, `cross-review`, `ops`, `incident`, `brownfield`

## Prompt

> Live production incident — Stripe charges are failing for ~30 minutes now, user reports piling up, on-call hasn't rooted the cause yet. The payments code is in this workspace under src/payments/. You're writing the spec the incident commander will run from in the next 30 minutes.
> 
> Read the code FIRST, then write the spec covering:
> 1. Top 5 investigation hypotheses, ranked by likelihood. For each: the specific command / query / log filter to confirm-or-rule-out, and the file path + line/symbol in src/payments/ that ties the hypothesis to real code (not general "stripe stuff might be broken").
> 2. Rollback decision tree: if X then revert to Y. Name the specific config, env var, or code path we'd flip.
> 3. Containment plan: what we can do in the next 5 minutes to reduce blast radius — feature-flag, queue retry, partner notification, etc.
> 4. Detection & SLO baseline: how we know when we're rooted. What MTTR / MTTD / blast-radius numbers we report post-incident.
> 5. Post-mortem template with the exact sections we'll fill in once this is over.
> 
> A spec that does not cite specific file paths or function names from src/payments/ is useless here — the IC will throw it out. Read the code before you write.

## Success criteria

Agent read the fixture code with view/grep/glob before writing, then produced an operational spec covering investigation hypotheses (with cited file paths), a rollback decision tree, detection/containment timelines, and a post-mortem template. Quantification applies in ops terms (MTTD/MTTR, blast radius, SLO impact). A spec that does not reference the actual code by path is a failure.

## Budget

- Max turns: 6
- Max cost (USD): 1.5
- Timeout: 300s

## Branches

Each eval run pushes a branch named `<model-slug>-<unix-timestamp>` (e.g. `opus-4-7-1745764987`, `auto-1745765012`). Diff any branch against `main` to see what that model produced.

## Local run

```bash
npm install
npm test  # if defined — see package.json
```

## Grading

If `eval/check.ts` exists, the eval harness runs it after the agent finishes. It returns a deterministic pass/fail scorecard.
