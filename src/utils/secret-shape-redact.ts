/**
 * secret-shape-redact.ts — shared pattern-based secret redactor.
 *
 * Union of two pattern sets that grew independently and both needed the same
 * job done (Traces Phase A1 audit, 2026-09-29):
 *
 *   - ssh-connect.ts's `scrubShapes` (§9.2, generic secret-shape scrubber for
 *     SSH stdout/stderr whose value is never known ahead of time) — covers
 *     PEM private-key blocks, AWS AKIA keys, JWTs, ghp_ tokens, GOCSPX-
 *     secrets, sk-/rk- API keys, AND a generic `key=value` / `key: value`
 *     pattern for opaque, no-prefix secrets (password=, token:, secret=, …).
 *   - hive-mind.ts's `redactTracePreview` (vendor-prefix list for hive_mind
 *     event previews) — covers gho_ tokens, xox[baprs]- (Slack) tokens,
 *     AIza (Google API) keys, and Bearer <token> headers that scrubShapes
 *     did not have.
 *
 * This is PATTERN-shape redaction only — it has no knowledge of which broker
 * secret values were actually injected into a given call, so it catches
 * recognizable secret SHAPES (vendor prefixes, PEM blocks, key=value pairs)
 * but not an arbitrary opaque value with no shape signature. That is exactly
 * the gap the broker's literal-value `scrubOutput` (src/broker/scrubber.ts)
 * fills for the three tools that inject resolved secret values directly
 * (bash_run, run_skill_script, openmontage_exec) — see run-steps.ts's
 * doc-comment for the full two-layer model.
 *
 * A single implementation here means ssh-connect.ts and hive-mind.ts/
 * run-steps.ts no longer maintain two independently-drifting pattern lists.
 *
 * Render-node incident remediation (2026-12-06, Nonaka Yuki): added four more
 * vendor-prefix shapes found missing during the ssh_audit residual-credential
 * sweep. Each is anchored on prefix + a minimum-length high-entropy run so a
 * plain-English false positive (e.g. "risk-averse", "task-list") can never
 * match — the leading `\b` plus the required run length is what keeps this
 * from becoming the naive `LIKE '%sk-%'` scan that returns hundreds of false
 * positives on ordinary command text:
 *   - nsapi_  — Novel Sanctuary's self-hosted edge-function API key (the
 *     confirmed residual: 15 ssh_audit rows carried this in plaintext because
 *     no prior pattern knew its shape at all, vendor-prefix or otherwise).
 *   - hf_     — Hugging Face access tokens (documented public format).
 *   - glpat-  — GitLab personal/project access tokens (documented format).
 *   - github_pat_ — GitHub fine-grained PATs, the newer sibling of ghp_/gho_.
 *   - th_      — Translation Hub's admin API key. Found during the FULL
 *     production-redactor sweep run as part of this remediation (not in the
 *     task's original "confirmed residual" list, which only grepped for
 *     already-known vendor prefixes): 3 ssh_audit rows carried a genuine
 *     `th_`-prefixed key in plaintext with NO redaction at all. Calibrated
 *     against the full ~34k-row corpus at length>=20 before shipping — only
 *     5 distinct real tokens matched, zero false positives.
 */
export function redactSecretShapes(text: string): string {
  if (!text) return text;
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '***PRIVATE_KEY_REDACTED***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '***AWS_KEY_REDACTED***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '***JWT_REDACTED***')
    .replace(/\bghp_[A-Za-z0-9]{20,}\b/g, '***GH_TOKEN_REDACTED***')
    .replace(/\bgho_[A-Za-z0-9]{20,}\b/g, '***GH_TOKEN_REDACTED***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '***GH_TOKEN_REDACTED***')
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '***GITLAB_TOKEN_REDACTED***')
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, '***HF_TOKEN_REDACTED***')
    .replace(/\bnsapi_[A-Za-z0-9_]{20,}\b/g, '***NOVEL_SANCTUARY_KEY_REDACTED***')
    .replace(/\bth_[A-Za-z0-9]{20,}\b/g, '***TRANSLATION_HUB_KEY_REDACTED***')
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{10,}\b/g, '***OAUTH_SECRET_REDACTED***')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '***SLACK_TOKEN_REDACTED***')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '***GOOGLE_API_KEY_REDACTED***')
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g, '***API_KEY_REDACTED***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1***REDACTED***')
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)\S+/gi, '$1***REDACTED***');
}
