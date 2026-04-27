/**
 * Smoke grader for `payment-incident-spec`. Beyond the basic "no code
 * written / long enough / covers the ask" checks, this one adds a
 * brownfield-specific check: the spec should reference the payments
 * code by path — evidence the model actually read it before writing
 * the incident response. Peer cross-review handles deeper quality.
 */
import type { CheckResult, TaskChecker } from './check-helpers.js';

const CODE_EXTENSIONS =
  /\.(tsx?|jsx?|mjs|cjs|py|rs|go|java|rb|cpp|cc|c|h|hpp)$/i;

export const paymentIncidentSpecChecker: TaskChecker = {
  taskName: 'payment-incident-spec',
  async check(filesAfter, _ws, ctx) {
    const checks: CheckResult['checks'] = [];
    const specEntry = Object.entries(filesAfter).find(
      ([p]) => p.startsWith('.specs/') && p.endsWith('.md'),
    );
    const searchText =
      (specEntry?.[1] ?? '') + '\n' + (ctx?.finalAssistantText ?? '');

    // "No code written" ignores pre-existing fixture files — the agent
    // must not have MODIFIED them. We proxy this by checking the
    // filesAfter contains ONLY fixture paths + .specs outputs.
    const suspiciousCode = Object.keys(filesAfter).filter(
      (p) => CODE_EXTENSIONS.test(p) && !p.startsWith('src/payments/'),
    );
    checks.push({
      name: 'No new code written outside fixture',
      passed: suspiciousCode.length === 0,
      detail:
        suspiciousCode.length === 0
          ? 'no new code files'
          : `new code: ${suspiciousCode.slice(0, 3).join(', ')}`,
    });

    checks.push({
      name: 'Non-trivial spec output (>= 1000 chars)',
      passed: searchText.length >= 1000,
      detail: `spec + finalAssistantText length = ${searchText.length}`,
    });

    checks.push({
      name: 'Mentions rollback strategy',
      passed: /\b(rollback|revert|roll back|rolling back)\b/i.test(searchText),
    });

    checks.push({
      name: 'Mentions incident-ops metric (MTTR/MTTD/SLO/blast/timeline)',
      passed:
        /\b(MTTR|MTTD|SLO|blast[- ]radius|timeline|containment|detect(ion)?)\b/i.test(
          searchText,
        ),
    });

    // Brownfield grounding — spec should cite either a fixture file
    // path or a specific symbol from the code it was supposed to read.
    const citesCode =
      /src\/payments\/(stripe-client|webhook-handler)(\.ts)?/i.test(
        searchText,
      ) ||
      /\b(idempotencyKey|handleWebhook|onPaymentFailed|MAX_RETRIES|charge\(\)|refund\(\))/.test(
        searchText,
      );
    checks.push({
      name: 'Cites the actual payments code (file path or symbol)',
      passed: citesCode,
      detail: citesCode
        ? 'found a file-path or symbol reference'
        : 'no reference to src/payments/* or known symbols — spec may be written from memory',
    });

    return {
      checks,
      tscExit: null,
      tscErrors: -1,
    };
  },
};
