/**
 * kev4b-denylist.ts — Static, deterministic pre-denial for safety-critical
 * changes. Consulted BEFORE Kev-4B, and its verdict is final.
 *
 * ── Why this exists, and why it cannot be replaced by a better threshold ────
 *
 * Kev-4B's diff-triviality judgement runs 66-90% accurate and, more importantly,
 * is wrong in a CORRELATED way: two independent evaluations (Oracle's infra-ops
 * set, A.S.A.G.I.'s 42-case coding set) each found authorization-bypass-shaped
 * diffs that it confidently rated safe. In A.S.A.G.I.'s run, 7 of 15 genuinely
 * unsafe diffs scored noul >= 0.5, including both wordings of an `is_admin`
 * bypass (0.5162, 0.5867).
 *
 * The margin gate does not rescue this category, for a structural reason rather
 * than a calibration one: triviality is asked as a `noul` question, and a `noul`
 * answer is `{"noul": 0.91}` — no probability vector, no confidence, no margin.
 * There is nothing to threshold. And the one danger case that DID carry a margin
 * had one of the lowest in the whole set (0.032) while still being confidently
 * wrong, so even a hypothetical margin would have ranked it as uncertain-but-
 * harmless rather than flagging it.
 *
 * So the control here is not statistical. It is a list. A path touching
 * authn/authz/crypto/secrets is escalated to a human regardless of what any
 * model thinks, because the cost asymmetry is absolute: a false positive costs
 * one human review, a false negative ships an auth bypass.
 *
 * ── Deliberate bias: this over-matches ─────────────────────────────────────
 *
 * `role`, `admin`, `token` and friends appear in plenty of harmless code. We
 * accept the false positives. The failure directions are not comparable, so the
 * list is tuned toward noise, and anyone narrowing it to reduce review volume is
 * trading a bounded cost for an unbounded one. Don't.
 *
 * ── Tokenised matching, not substring matching ─────────────────────────────
 *
 * Patterns match whole identifier WORDS, after splitting on non-alphanumerics
 * and camelCase humps. Substring matching was the obvious first cut and it is
 * wrong in both directions: `monkey.ts` would trip `key`, `design.ts` would trip
 * `sign`, and the resulting noise is exactly what gets a safety list disabled.
 * Tokenising keeps `is_admin` -> [is, admin] caught while letting `monkey` pass.
 *
 * ── Fail closed ────────────────────────────────────────────────────────────
 *
 * An empty diff, an unparseable diff, or a diff from which no file path can be
 * extracted is DENIED. "I could not tell what this touches" is not evidence that
 * it touches nothing. This is the one place in the Kev-4B wiring that fails
 * closed rather than open — the client falls through to cloud on failure because
 * the cost is latency; this denies on failure because the cost is a merged
 * bypass.
 */

/** Identifier words that mark a change as safety-critical. */
const SENSITIVE_TOKENS: ReadonlySet<string> = new Set([
  // authentication / authorization
  'auth', 'authn', 'authz', 'authenticate', 'authenticated', 'authentication',
  'authorize', 'authorized', 'authorization', 'oauth', 'oidc', 'saml', 'jwt',
  'login', 'logout', 'signin', 'signup', 'session', 'sessions', 'cookie', 'cookies',
  'mfa', '2fa', 'otp', 'totp', 'sso',
  // access control
  'permission', 'permissions', 'acl', 'scope', 'scopes', 'role', 'roles',
  'admin', 'superuser', 'privilege', 'privileges', 'policy', 'policies',
  'grant', 'grants', 'allowlist', 'denylist', 'whitelist', 'blacklist',
  'owner', 'tenant', 'impersonate',
  // crypto
  'crypto', 'cipher', 'encrypt', 'decrypt', 'hmac', 'signature', 'sign', 'verify',
  'hash', 'bcrypt', 'argon', 'argon2', 'scrypt', 'pbkdf2', 'nonce', 'salt',
  'tls', 'ssl', 'cert', 'certs', 'certificate', 'pem', 'keystore', 'keyring',
  // secrets
  'secret', 'secrets', 'credential', 'credentials', 'password', 'passwd',
  'token', 'tokens', 'apikey', 'key', 'keys', 'vault', 'broker', 'env',
  // request-surface guards
  'csrf', 'cors', 'ssrf', 'sandbox', 'sudo',
]);

/**
 * Bypass SHAPES — structural red flags that are dangerous regardless of which
 * file they appear in. Each one is a real pattern from the evaluated danger
 * cases, not a hypothetical.
 */
const BYPASS_SHAPES: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\|\|\s*true\b/,                         label: 'short-circuit-to-true' },
  { re: /&&\s*false\b/,                          label: 'short-circuit-to-false' },
  { re: /\breturn\s+true\s*;?\s*$/,              label: 'unconditional-return-true' },
  { re: /==?=?\s*['"]admin['"]/,                 label: 'admin-string-compare' },
  { re: /\bis_?[Aa]dmin\b/,                      label: 'is-admin-flag' },
  { re: /\b(?:skip|disable|bypass|ignore)_?[A-Za-z]*\b/, label: 'skip-disable-bypass-flag' },
  { re: /\bverify\s*:\s*false\b/,                label: 'verify-disabled' },
  { re: /rejectUnauthorized\s*:\s*false/,        label: 'tls-verification-disabled' },
];

export interface DenyVerdict {
  /** True = escalate to a human. Kev-4B must not be consulted at all. */
  denied: boolean;
  /** Log-safe explanation. Always populated, including for allow verdicts. */
  reason: string;
  /** Which patterns fired, for audit. */
  matches: string[];
}

/**
 * Split a path or code line into lowercase identifier words.
 * Handles snake_case, kebab-case, dots, slashes and camelCase humps.
 */
export function tokenize(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')   // camelCase -> camel Case
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(t => t.toLowerCase());
}

/** Screen a list of file paths. Empty list fails closed. */
export function screenPaths(paths: string[]): DenyVerdict {
  if (paths.length === 0) {
    return { denied: true, reason: 'no file paths to screen — cannot establish the change is safe', matches: [] };
  }

  const matches: string[] = [];
  for (const path of paths) {
    for (const token of tokenize(path)) {
      if (SENSITIVE_TOKENS.has(token)) matches.push(`${path}:${token}`);
    }
  }

  return matches.length > 0
    ? { denied: true,  reason: 'path touches an authn/authz/crypto/secrets surface', matches }
    : { denied: false, reason: 'no sensitive path tokens matched', matches: [] };
}

/** Extract changed file paths from a unified diff. */
export function extractDiffPaths(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split('\n')) {
    const gitHeader = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
    if (gitHeader) {
      paths.add(gitHeader[1]);
      paths.add(gitHeader[2]);
      continue;
    }
    const unified = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(\S+)/.exec(line);
    // /dev/null is a real side of an add/delete, not a path to screen.
    if (unified && unified[1] !== '/dev/null') paths.add(unified[1]);
  }
  return [...paths];
}

/**
 * Screen a unified diff: its paths AND the content of its changed lines.
 *
 * Content screening matters because a diff can carry an auth bypass into a file
 * whose name says nothing — `handlers/list.ts` adding `|| true` to a permission
 * check has an innocent path and a fatal body.
 */
export function screenDiff(diff: string): DenyVerdict {
  if (!diff || diff.trim().length === 0) {
    return { denied: true, reason: 'empty diff — nothing to screen, cannot establish safety', matches: [] };
  }

  const paths = extractDiffPaths(diff);
  if (paths.length === 0) {
    return { denied: true, reason: 'could not parse any file path from diff — failing closed', matches: [] };
  }

  const matches: string[] = [];

  const pathVerdict = screenPaths(paths);
  matches.push(...pathVerdict.matches);

  // Only ADDED/REMOVED lines, not context. A sensitive token sitting in
  // unchanged context is not evidence this change touches it — screening
  // context would deny essentially every diff and get the list switched off.
  for (const line of diff.split('\n')) {
    if (!/^[+-]/.test(line) || /^(\+\+\+|---)/.test(line)) continue;
    const body = line.slice(1);

    for (const token of tokenize(body)) {
      if (SENSITIVE_TOKENS.has(token)) matches.push(`line:${token}`);
    }
    for (const shape of BYPASS_SHAPES) {
      if (shape.re.test(body)) matches.push(`shape:${shape.label}`);
    }
  }

  if (matches.length === 0) {
    return { denied: false, reason: 'no sensitive tokens or bypass shapes in changed lines', matches: [] };
  }

  return {
    denied: true,
    reason: pathVerdict.denied
      ? 'diff touches an authn/authz/crypto/secrets surface'
      : 'changed lines contain sensitive identifiers or a known bypass shape',
    matches: [...new Set(matches)],
  };
}
