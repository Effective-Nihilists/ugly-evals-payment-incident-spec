# Payment Incident Spec
**Generated:** 2026-04-27  
**IC use:** Run top-to-bottom. Every hypothesis has a confirm/rule-out command and a code anchor. Skip nothing.

---

## 1. Top 5 Hypotheses — Ranked by Likelihood

---

### H1 — 4xx card errors retried 5× each, exhausting Stripe rate limit or connection pool
**Likelihood: HIGHEST** — bug is literally documented in the source code.

`src/payments/stripe-client.ts:70-72` contains this comment:
```
// (Bug: this includes 4xx card errors, which we should NOT retry.
// Under load this turns retriable transient failures into
// multi-attempt 4xx cascades.)
```
The catch block in `charge()` (line 68-76) does not filter on `e.statusCode`. Every card decline, `card_declined`, `insufficient_funds`, or `invalid_cvc` error gets retried `MAX_RETRIES = 5` times (line 11) with up to `250 * 2^4 = 4000 ms` total backoff (line 12). Under a surge in failed payments (e.g. a cohort of expired cards, a fraud spike, or a new signup flow pushing bad payment methods), this multiplies Stripe API calls by 5× and chews through Stripe's per-second rate limit.

**Confirm/rule-out:**
```bash
# Count Stripe 429 responses in the last 30 min
grep '"status":429' /var/log/app/*.log | grep stripe | wc -l

# Or if structured logs go to a log aggregator:
# filter: service=payments AND stripe_status=429 AND timestamp > now-30m

# Stripe Dashboard → Developers → Logs → filter by HTTP 429
# If you see bursts of 429s aligned with user complaint timestamps → confirmed

# Check how many payment_intent.create calls fired per minute:
grep 'paymentIntents.create' /var/log/app/*.log | \
  awk '{print $1}' | cut -c1-16 | sort | uniq -c
```

**Code anchor:** `src/payments/stripe-client.ts:68` — the catch block inside `charge()` that unconditionally retries.

**Fix if confirmed:** See rollback H1 in Section 2.

---

### H2 — `STRIPE_SECRET_KEY` env var missing, rotated, or pointing to wrong environment (test vs live)
**Likelihood: HIGH** — one bad deploy flipping the key causes 100% failure rate instantly.

`src/payments/stripe-client.ts:15-19` — `client()` reads `process.env['STRIPE_SECRET_KEY']` on first call and throws `Error('STRIPE_SECRET_KEY not set')` if absent. If the key was rotated in Stripe Dashboard without updating the env, all calls to `client()` will throw before ever reaching Stripe. If the key is set but is the test-mode key (`sk_test_...`) in production, Stripe returns `401` for all live-mode payment methods.

Also: `src/payments/webhook-handler.ts:10` instantiates a second Stripe client directly (not via the `client()` singleton) — if the env var changed, both are affected simultaneously.

**Confirm/rule-out:**
```bash
# Check the live value of the key in the running process:
printenv STRIPE_SECRET_KEY | cut -c1-10
# Healthy: should start with sk_live_
# Broken: empty, sk_test_, or truncated

# Check for the specific throw in logs:
grep 'STRIPE_SECRET_KEY not set' /var/log/app/*.log | tail -20

# Confirm Stripe API key mode from Stripe Dashboard:
# Developers → API Keys → verify the restricted/secret key last-used timestamp
```

**Code anchor:** `src/payments/stripe-client.ts:17-18` — the key guard; `webhook-handler.ts:10` — the second direct instantiation that would also fail.

---

### H3 — Stripe API version `2024-10-28.acacia` deprecated or behavior-changed
**Likelihood: MEDIUM** — Stripe does retire preview versions; `.acacia` suffix is a named beta/preview channel.

Both files pin `apiVersion: '2024-10-28.acacia'` (`stripe-client.ts:19`, `webhook-handler.ts:11`). If Stripe retired this version or pushed a breaking behavior change to it, all API calls would fail or return unexpected shapes.

**Confirm/rule-out:**
```bash
# Check Stripe's response headers for deprecation warnings (if logged):
grep -i 'stripe-version\|deprecated\|sunset' /var/log/app/*.log | tail -30

# Hit Stripe changelog: https://stripe.com/docs/upgrades
# Look for any changes to 2024-10-28.acacia effective today or within the last week.

# Direct API probe (use read-only key):
curl -s https://api.stripe.com/v1/payment_intents \
  -u "$STRIPE_SECRET_KEY:" \
  -H "Stripe-Version: 2024-10-28.acacia" \
  -d "limit=1" | jq '.error // "ok"'
# If returns error.type=invalid_request_error mentioning version → confirmed
```

**Code anchor:** `src/payments/stripe-client.ts:19` and `webhook-handler.ts:11` — both hardcode the same version string.

---

### H4 — Idempotency key collision causing `charge()` to return a prior failed intent
**Likelihood: MEDIUM-LOW** — possible during a retry storm or if `orderId` is reused across orders.

`src/payments/stripe-client.ts:32-37` — `idempotencyKey()` returns `charge:${userId}:${orderId}:${attempt + 1}`. The note at lines 28-30 explains that a user-initiated retry after a prior failure is supposed to get a new key, but that requires the caller to increment `args.attempt`. If the caller always passes `attempt: 0` (or omits it, defaulting to 0 at line 52), every retry gets the same idempotency key. Stripe will return the result of the **first** attempt — which is the failure that prompted the retry.

**Confirm/rule-out:**
```bash
# Find calls to charge() that repeatedly pass the same userId+orderId:
grep '"idempotencyKey":"charge:' /var/log/app/*.log | \
  awk -F'"idempotencyKey":"' '{print $2}' | cut -d'"' -f1 | \
  sort | uniq -d | head -20
# Duplicates here mean callers aren't incrementing attempt

# Check Stripe Dashboard → Developers → Logs → filter by idempotency key
# If same key appears multiple times returning the same error → confirmed
```

**Code anchor:** `src/payments/stripe-client.ts:52` — `const attempt = args.attempt ?? 0` — callers that never pass `attempt` always key on attempt=0.

---

### H5 — `STRIPE_WEBHOOK_SECRET` rotated, causing webhook signature failures and Stripe retry storm
**Likelihood: LOWER** — wouldn't block charges directly, but Stripe retries failed webhooks aggressively, which can cause confusion about payment state.

`src/payments/webhook-handler.ts:20-22` — `handleWebhook()` throws `'STRIPE_WEBHOOK_SECRET not set'` if the env var is absent. If the webhook secret was rotated, every inbound webhook returns 400/500 to Stripe. Stripe retries at 1 hr / 6 hr / 24 hr intervals. The handlers at lines 53-68 (`onPaymentSucceeded`, `onPaymentFailed`, `onChargeRefunded`) **only log** — they do not update order state — so a webhook failure won't block charges, but it will leave order state stale and may mask the true failure signal.

**Confirm/rule-out:**
```bash
grep 'webhook signature verification failed' /var/log/app/*.log | tail -20

# Stripe Dashboard → Developers → Webhooks → check delivery failure rate
# If >0 failures in last 30 min → investigate, but note this is not the charge blocker
```

**Code anchor:** `webhook-handler.ts:26-34` — the `constructEvent` try/catch that rethrows on bad signature.

---

## 2. Rollback Decision Tree

```
IF H1 confirmed (retry cascade / 429s from Stripe):
  → Hotfix: src/payments/stripe-client.ts:68-76
    Add guard:  if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) throw e;
    Deploy hotfix immediately.
  → Short-term containment: reduce MAX_RETRIES (line 11) from 5 to 1 in env or config
    if a feature flag controls it, flip it; otherwise patch and redeploy.

IF H2 confirmed (wrong/missing STRIPE_SECRET_KEY):
  → Flip env var: set STRIPE_SECRET_KEY=sk_live_<correct key> in secrets manager
  → Rolling restart — no code change required.
  → Verify: printenv STRIPE_SECRET_KEY in new pods starts with sk_live_

IF H3 confirmed (API version deprecated):
  → src/payments/stripe-client.ts:19 and webhook-handler.ts:11
    Change apiVersion from '2024-10-28.acacia' to the latest stable (e.g. '2024-06-20')
    Deploy. Stripe version is sent per-request so this takes effect immediately on deploy.

IF H4 confirmed (idempotency key collision):
  → Callers of charge() must pass an incrementing attempt counter.
  → If caller code is in this repo, find all charge() invocations:
      grep -rn "charge(" src/ --include="*.ts"
    and verify they increment attempt on each user-initiated retry.
  → Immediate mitigation: document the issue for support; no server-side fix
    can retroactively change keys already cached by Stripe.

IF H5 confirmed (webhook secret rotated):
  → Set STRIPE_WEBHOOK_SECRET to the new secret from Stripe Dashboard.
  → Rolling restart. Note: this does NOT affect charge success — charges will
    work even with webhook failures. Fix this, but it's not the outage root cause.
```

---

## 3. Containment Plan — Next 5 Minutes

**Do immediately (parallel, no deploy required):**

1. **Check Stripe status page** — stripe.com/docs/system-status. If Stripe is degraded, set user-facing banner and stop investigation of our code.

2. **Inspect live env vars** in the running container/pod:
   ```bash
   printenv STRIPE_SECRET_KEY | cut -c1-10  # must be sk_live_
   printenv STRIPE_WEBHOOK_SECRET | wc -c   # must be > 0
   ```

3. **Reduce retry exposure** — if you have a feature flag or env var controlling `MAX_RETRIES` (currently hardcoded to 5 at `stripe-client.ts:11`), drop it to 1 to stop 4xx cascade amplification immediately. If no flag exists, a one-line env-var patch + redeploy takes ~3 min.

4. **Throttle or pause new charge attempts** — if there is a job queue or background payment processor, pause it. Let users in flight finish; hold new submissions. This prevents the retry cascade from growing while you diagnose.

5. **Alert Stripe partner support** if 30 min into incident — Stripe has a dedicated support channel for live-mode issues. A rate-limit lift or emergency bypass is possible if you're getting 429s.

6. **Do NOT revert the entire payments module** without confirming a hypothesis — a blind revert could introduce double-billing risk if idempotency keys from the current deploy are reused by the reverted code.

---

## 4. Detection & SLO Baseline

**How we know we're rooted:**

- Stripe Dashboard → Developers → Logs shows charge attempts returning 2xx at pre-incident rate
- App logs: `[webhook] payment ... succeeded` entries resume at baseline rate
- Error rate for `paymentIntents.create` drops below 1% (baseline)
- No new user complaints in 5-minute window after fix deploys

**Metrics to pull for post-incident report:**

| Metric | Command / Source |
|--------|-----------------|
| MTTD (detect → page) | Timestamp of first user complaint or alert vs. timestamp of first charge failure in logs |
| MTTR (page → fix live) | Timestamp of fix deploy vs. pager timestamp |
| Blast radius — failed charges | `grep 'paymentIntents.create' logs \| grep error \| wc -l` during window |
| Blast radius — affected users | `grep 'paymentIntents.create' logs \| grep error \| awk '{print $userId}' \| sort -u \| wc -l` |
| Duplicate Stripe calls (H1) | Stripe Dashboard → Logs → count calls per unique idempotency key prefix |
| Revenue at risk | (failed charge count) × (average order value) |

**SLO targets (for baseline comparison):**
- Charge success rate SLO: ≥99.5% over any 5-minute window
- Webhook delivery success: ≥99% over any 1-hour window
- p99 charge latency: ≤5s (note: H1's retry cascade with 4s max backoff can push this to 7.75s)

---

## 5. Post-Mortem Template

```
# Payment Outage Post-Mortem — YYYY-MM-DD

## Summary
One paragraph. What broke, for how long, how many users affected, root cause in one sentence.

## Timeline (all times UTC)
- HH:MM — First charge failure observed in logs
- HH:MM — First user complaint received
- HH:MM — On-call paged
- HH:MM — Incident commander assigned
- HH:MM — Root cause identified (which hypothesis from spec)
- HH:MM — Fix deployed
- HH:MM — Charge success rate returned to baseline
- HH:MM — Incident closed

## Root Cause
Which hypothesis was confirmed. Specific file + line. What changed (deploy, env var, Stripe-side) that triggered it.

## Impact
- Duration: X minutes
- Failed charges: N
- Affected users: N
- Estimated revenue at risk: $N
- Duplicate Stripe API calls (if H1): N

## What Went Well
- Detection: how quickly we identified the problem
- Response: what worked in the playbook
- Containment: what reduced blast radius

## What Went Wrong
- Detection gaps (e.g. no alert on charge error rate)
- Code issues (e.g. the retry bug at stripe-client.ts:68 was documented but not fixed)
- Process gaps (e.g. no runbook existed before this incident)

## Action Items
| Item | Owner | Due | Priority |
|------|-------|-----|----------|
| Fix 4xx retry bug — stripe-client.ts:68 | | | P0 |
| Add charge success rate alert (SLO ≥99.5%) | | | P0 |
| Externalize MAX_RETRIES to env/feature flag | | | P1 |
| Webhook handlers write to DB, not just console.log | | | P1 |
| Add STRIPE_SECRET_KEY rotation runbook to onboarding | | | P2 |
| Validate idempotency key scheme with caller audit | | | P1 |

## Lessons Learned
Specific, actionable. Not "be more careful" — identify the systemic gap.
```

---

## Quick Reference Card (post on incident bridge)

```
MOST LIKELY → stripe-client.ts:68 retrying 4xx errors 5x → Stripe 429s
CHECK NOW   → printenv STRIPE_SECRET_KEY (must start sk_live_)
CHECK NOW   → Stripe Dashboard → Logs → any 429 or 401 in last 30m?
FAST FIX    → Drop MAX_RETRIES env or flag to 1; redeploy
ROLLBACK    → No single "revert" — see Section 2 per hypothesis
RESOLVED WHEN → Stripe charge success rate back to ≥99.5% for 5 consecutive minutes
```
