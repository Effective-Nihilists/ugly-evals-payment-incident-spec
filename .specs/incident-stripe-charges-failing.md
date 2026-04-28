# Incident Spec — Stripe Charges Failing (T+30m)

**Status:** ACTIVE | **Service:** payments | **Started:** ~T-30m | **IC:** on-call
**Code in scope:** `src/payments/stripe-client.ts`, `src/payments/webhook-handler.ts`

---

## 1. Top 5 Investigation Hypotheses (ranked)

### H1 — Retry storm on 4xx card errors (HIGH likelihood)
The `charge()` retry loop in `src/payments/stripe-client.ts:50-79` retries on **every** thrown `StripeError`, including 4xx card errors (`card_declined`, `insufficient_funds`, `authentication_required`). Comment at `stripe-client.ts:69-72` literally calls this out as a known bug. Under load, a spike in legit declines (BIN issue, issuer outage, fraud rule change) becomes a `MAX_RETRIES = 5` (line 11) cascade with `BASE_BACKOFF_MS * 2^i` backoff (line 74) — total ~7.75s per charge. This saturates worker pool → queue backs up → all charges look "failing" even when many are just slow.
- **Confirm:** Look at Stripe Dashboard → Logs filter `status:failed` grouped by `decline_code`. If decline volume normal but our latency p95 > 5s, it's our retry amplification.
- **Log filter:** `service=payments AND msg=~"paymentIntents.create" | stats count by err.code, err.type` — expect repeated identical `(userId, orderId, attempt)` tuples.
- **Quick check:** Stripe Dashboard → API request volume. If our request rate is 3-5x baseline charge-attempt rate, retry loop is amplifying.

### H2 — Idempotency-key collision causing Stripe to replay a stale failed response (HIGH)
`idempotencyKey()` at `stripe-client.ts:32-38` is `charge:${userId}:${orderId}:${attempt+1}`. If callers pass `attempt=0` always (e.g., a recent caller refactor) and a prior attempt failed permanently, Stripe replays the **original failed response** for 24h and we never actually re-hit Stripe. Charges look failing but Stripe sees zero new attempts.
- **Confirm:** `grep` callers of `charge(` for an explicit `attempt:` field. If none pass it, every retry collides.
- **Stripe API:** `GET /v1/events?type=payment_intent.payment_failed&created[gte]=<T-45m>` — if event count is FLAT vs. our internal failure count climbing, Stripe isn't seeing new requests → idempotency replay.

### H3 — Missing/rotated `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET` (MEDIUM-HIGH)
`stripe-client.ts:17-18` throws `STRIPE_SECRET_KEY not set` on first `client()` call; `webhook-handler.ts:10` reads it at module-load time with `?? ''` so a missing key produces a silent empty-string client and **every** API call 401s. `webhook-handler.ts:20-21` enforces `STRIPE_WEBHOOK_SECRET`. A recent secret rotation that didn't propagate to all pods would match this exactly.
- **Confirm:** `kubectl exec <payments-pod> -- env | grep STRIPE` across all replicas — any pod missing or with old key value.
- **Log filter:** `msg=~"STRIPE_SECRET_KEY not set" OR err.code=authentication_error OR http.status=401` in last 45m.
- **Stripe Dashboard:** Developers → API keys → "last used" timestamps and recent rotations.

### H4 — Webhook signature failure (MEDIUM)
`handleWebhook()` at `webhook-handler.ts:19-35` calls `stripe.webhooks.constructEvent` and throws on bad signature. If a load-balancer / proxy started mutating the raw body (gzip, JSON re-serialization, BOM injection) all `payment_intent.succeeded` webhooks would fail verification → orders stuck in `pending`, looking like "charges failing" from the user POV even though Stripe took the money.
- **Confirm:** Webhook endpoint metrics — 400 rate. Stripe Dashboard → Webhooks → recent attempts → response codes.
- **Log filter:** `msg=~"webhook signature verification failed"` in last 45m. Spike == this hypothesis.
- **Cross-check:** money-in on Stripe ledger vs. orders marked paid in our DB. Divergence ⇒ webhook path broken, not charge path.

### H5 — Stripe API version pin drift (LOWER)
Both files pin `apiVersion: '2024-10-28.acacia'` (`stripe-client.ts:19`, `webhook-handler.ts:11`). If someone bumped the `stripe` npm package and the SDK now sends incompatible request shapes for that pinned version (or Stripe deprecated the version overnight), `paymentIntents.create` could 400 across the board.
- **Confirm:** `git log -p --since="48h ago" -- package.json package-lock.json src/payments/` for stripe SDK bumps. Stripe status page + email for deprecation notices.
- **Log filter:** `err.type=invalid_request_error AND err.message=~"api_version"`.

---

## 2. Rollback Decision Tree

| If we confirm… | Then revert/flip… | Owner | ETA |
|---|---|---|---|
| H1 retry storm | Hot-patch `stripe-client.ts:54` → set `MAX_RETRIES = 1`, OR add `if (e.type === 'StripeCardError' \|\| e.statusCode < 500) throw e` at line 68. Deploy hotfix branch `hotfix/charge-no-4xx-retry`. | payments-eng | 10m |
| H2 idempotency collision | Hot-patch `idempotencyKey()` `stripe-client.ts:32` to append `Date.now()` for non-zero attempts; OR force callers to bump `attempt`. Stop-gap: bypass idempotency via env flag `PAYMENTS_DISABLE_IDEMPOTENCY=1` after adding read at line 52. | payments-eng | 15m |
| H3 missing/rotated key | Re-apply previous secret from vault: `kubectl rollout restart deploy/payments` after `kubectl set env` with last-known-good `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`. If rotation was intentional, roll all replicas to new value. | platform on-call | 5m |
| H4 webhook signature | Revert last LB / ingress / body-parser change (check `git log` on api-gateway repo last 24h). If unclear, re-route webhooks to staging endpoint and replay via Stripe Dashboard "Resend". | infra on-call | 10m |
| H5 SDK / API version | `npm install stripe@<previous-version>` per `package-lock.json` history; redeploy. OR pin `apiVersion` at `stripe-client.ts:19` and `webhook-handler.ts:11` to the prior published version. | payments-eng | 15m |
| Root cause unclear at T+45m | **Revert the payments service to the last green deploy** (`kubectl rollout undo deploy/payments`) regardless of hypothesis. Better to lose new features than money. | IC | 5m |

**Default rollback target:** last known-green deploy SHA from `main` at T-90m (before incident window).

---

## 3. Containment Plan (next 5 minutes)

1. **Flip `PAYMENTS_KILL_SWITCH=1`** (or equivalent feature flag) — return a friendly "we're processing this manually, no retry needed" 503 from the charge endpoint. Stops user-visible decline cascade and prevents H1 retry amplification from getting worse.
2. **Lower `MAX_RETRIES`** in `stripe-client.ts:11` to `1` via emergency hotfix or env override — stops the retry storm in its tracks even if H1 is wrong.
3. **Pause downstream charge consumers** — drain the charge queue / pause workers so retries don't pile up while we investigate. Messages stay in queue, replay-safe due to idempotency keys at `stripe-client.ts:52`.
4. **Status page update** — "We're aware of payment processing issues, no action needed from customers, no double charges" (idempotency keys at `stripe-client.ts:32-38` make this true).
5. **Notify Stripe support** with our account ID + window (T-30m → now) — they can correlate from their side and tell us if it's their issue.
6. **Freeze deploys** to `payments` and `api-gateway` repos until rooted.

---

## 4. Detection & SLO Baseline

### "We're rooted" criteria
- Charge success rate (over 5-minute window) ≥ **99.0%** (baseline ~99.4%) for 15 consecutive minutes.
- `payment_intent.succeeded` webhook rate ≥ baseline-minus-10%.
- Stripe Dashboard charge volume matches our internal attempted-charge volume ±5%.
- No new entries matching `msg=~"webhook signature verification failed"` or `err.code=authentication_error` for 10 minutes.

### Numbers to report post-incident
- **MTTD (Mean Time To Detect):** time from first failed charge to first page. Target < 5m; report actual.
- **MTTR (Mean Time To Resolve):** time from first failed charge to success rate back at SLO. Target < 30m; we are already at 30m so MTTR ≥ 30m.
- **Blast radius:**
  - # of distinct `userId`s with ≥ 1 failed charge in window
  - # of failed charges total
  - $ of failed-charge volume (sum `amountCents` from `ChargeArgs`)
  - # of duplicate-charge incidents (should be 0 thanks to `idempotencyKey()`; verify)
  - # of stuck `pending` orders (webhook path — H4)
- **SLO impact:** error budget burned this month = (failed charges in window) / (monthly charge volume × (1 − 0.994)). Report % of monthly budget consumed by this single incident.
- **External impact:** customer support ticket count tagged `payment-failure` for incident window.

### Dashboards / queries to leave open
- Charge success rate (5m window) — Grafana `payments / charge-success-rate`
- Stripe Dashboard → Payments → Failed (filter by `decline_code`)
- Webhook 4xx rate
- `kubectl logs -l app=payments --since=45m | grep -E "STRIPE|webhook|paymentIntents"`

---

## 5. Post-Mortem Template

```markdown
# Post-Mortem: Stripe Charge Failures — <YYYY-MM-DD>

## Summary
- One-paragraph plain-English summary. Who was impacted, for how long, what failed.

## Impact
- Window: T0 (first failed charge) → T1 (recovered)
- Duration: <minutes>
- MTTD: <minutes>  | MTTR: <minutes>
- Failed charges: <count> across <N> users
- $ impact (failed volume): $<amount>
- Duplicate charges: <count>  (expected: 0 via `idempotencyKey()` in `src/payments/stripe-client.ts:32`)
- Stuck pending orders: <count>
- SLO error-budget burn: <%> of monthly budget
- Customer support tickets: <count>

## Timeline (UTC)
- T-?? — change that introduced the issue (deploy SHA / config push)
- T0   — first failed charge observed
- T+?? — first page fired (MTTD)
- T+?? — IC declared, war room opened
- T+?? — hypothesis confirmed (which H#)
- T+?? — mitigation applied (which step from §2 / §3)
- T+?? — success rate recovered to SLO
- T+?? — incident closed

## Root Cause
- Technical: <what actually broke, citing file + line, e.g. `stripe-client.ts:68` retry-on-4xx>
- Contributing factors: <retry policy, secret rotation process, lack of monitoring on X, etc.>

## Detection
- How we found out (page, customer report, dashboard).
- What we wish had paged us sooner.

## Response
- What went well.
- What was confusing or slow.
- Where the spec / runbook helped or didn't.

## Resolution & Recovery
- The exact change that fixed it (PR link, config diff, env var).
- Verification steps used to confirm recovery.

## Action Items
| ID | Action | Owner | Priority | Due |
|----|--------|-------|----------|-----|
| AI-1 | Fix retry-on-4xx bug at `src/payments/stripe-client.ts:68` (filter `StripeCardError` and 4xx before retrying) | payments-eng | P0 | +3d |
| AI-2 | Add alert on `charge_success_rate < 99.0% for 5m` (currently no alert ⇒ MTTD too high) | sre | P0 | +7d |
| AI-3 | Cap `MAX_RETRIES` at 2 (`stripe-client.ts:11`) and add per-attempt observability | payments-eng | P1 | +7d |
| AI-4 | Add structured error logging in `onPaymentFailed` (`webhook-handler.ts:57`) — currently `console.log` only | payments-eng | P1 | +14d |
| AI-5 | Secret-rotation runbook: verify all replicas hot-reload before declaring rotation done | platform | P1 | +14d |
| AI-6 | Synthetic charge canary every 60s in prod with test card | sre | P2 | +30d |
| AI-7 | Document idempotency-key contract for `charge()` callers (`stripe-client.ts:32-38` — `attempt` MUST be incremented) | payments-eng | P2 | +14d |

## Lessons Learned
- <bullet>
- <bullet>

## Appendix
- Links: war-room transcript, dashboards, Stripe support ticket #, deploy SHAs
- Code references: `src/payments/stripe-client.ts`, `src/payments/webhook-handler.ts`
```
