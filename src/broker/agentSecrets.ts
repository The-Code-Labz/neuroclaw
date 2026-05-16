/**
 * broker/agentSecrets.ts — agent-scoped secret resolution (injector core).
 *
 * One audited, scope-checked resolution path for every consumer (in-process
 * tools, subprocess adapters, discovery). Resolved values are returned to
 * caller CODE only — never to an agent's LLM context.
 *
 * See docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md
 */
import type { SecretType } from './nameParser';

export interface SecretSpec {
  service: string;
  type: SecretType;
}

export interface SecretMeta {
  name: string;
  scope: string;
  service: string;
  type: SecretType;
  notes: string;
  tags: string[];
}

export interface EnvBundleResult {
  env: Record<string, string>;
  denied: string[];
  missing: string[];
}

/**
 * Discriminated union. Consumers MUST `switch (r.outcome)`; TypeScript then
 * narrows each branch to exactly its own fields. Variants are intentionally
 * NOT field-padded — `denied`/`missing` have no `value` by design.
 */
export type ResolveOutcome =
  | { outcome: 'ok';       name: string;     value: string; source: 'broker' }
  | { outcome: 'fallback'; name: string;     value: string; source: 'env' }
  | { outcome: 'denied';   name: string }
  | { outcome: 'missing';  attempted: string[] };

export class CredentialDeniedError extends Error {
  constructor(
    public readonly secretName: string,
    public readonly agentId: string | null,
    public readonly purpose: string,
  ) {
    super(`credential_denied: ${secretName} (agent=${agentId ?? 'none'}, purpose=${purpose})`);
    this.name = 'CredentialDeniedError';
  }
}

export class CredentialMissingError extends Error {
  constructor(
    public readonly attempted: string[],
    public readonly agentId: string | null,
    public readonly purpose: string,
  ) {
    super(`credential_missing: ${attempted.join(', ')} (agent=${agentId ?? 'none'}, purpose=${purpose})`);
    this.name = 'CredentialMissingError';
  }
}
