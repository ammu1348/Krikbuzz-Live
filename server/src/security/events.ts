/**
 * Phase 9C security-event counters (Admin "Security events").
 *
 * Actual aggregated counts since process start — nothing else is
 * stored: no passwords, JWTs, API keys, raw payloads, emails, IPs
 * or other PII, ever. Counters are bounded (saturate, never grow
 * memory) and reset on restart, which the Admin UI labels honestly
 * with the since timestamp. A validation failure is counted as an
 * invalid request, not labelled an "attack": these are operational
 * signals, not accusations.
 */

export type SecurityEventKind =
  | "rejectedAuth"
  | "rateLimit"
  | "unauthorized"
  | "invalidRequests"
  | "rejectedChat"
  | "wsRejections";

export interface SecurityEventSnapshot {
  /** ISO time this process started counting. */
  since: string;
  rejectedAuth: number;
  rateLimit: number;
  unauthorized: number;
  invalidRequests: number;
  rejectedChat: number;
  wsRejections: number;
}

const MAX_COUNT = 1_000_000_000;

const startedAt = new Date().toISOString();
const counters: Record<SecurityEventKind, number> = {
  rejectedAuth: 0,
  rateLimit: 0,
  unauthorized: 0,
  invalidRequests: 0,
  rejectedChat: 0,
  wsRejections: 0
};

export function recordSecurityEvent(kind: SecurityEventKind): void {
  if (counters[kind] < MAX_COUNT) counters[kind] += 1;
}

export function securityEventSnapshot(): SecurityEventSnapshot {
  return { since: startedAt, ...counters };
}

/** Test-only reset so suites can assert exact deltas. */
export function resetSecurityEventsForTests(): void {
  for (const kind of Object.keys(counters) as SecurityEventKind[]) {
    counters[kind] = 0;
  }
}
