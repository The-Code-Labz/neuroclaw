// Completion-evidence checks for the review→done gate.
//
// Closes the "false-done" class of bug: a task landing at `done` with an EMPTY
// `output` field and zero actual work on disk. Three instances were caught by
// hand (agent-capability sweep, ASAGI's b752dd4a tool-calling task, and the
// general pattern) — at the time of writing 146 / 1114 `done` rows (13%) had a
// null-or-blank output, so this is systemic, not incidental.
//
// Two deterministic, cheaply-verifiable claims are checked here:
//   1. There is SOME output at all. No artifact → nothing was demonstrably done.
//   2. Any commit hash the output CITES actually resolves in the local git
//      object store. ASAGI's task reported a commit that `git log --all` had
//      never heard of; that is a fabricated artifact and must not pass.
//
// Design constraints (mirrors ./task-classification, the reconcile-gate module):
//   • Dependency-free leaf — importable from both the reviewer and the manager
//     without cycles.
//   • Fail-OPEN on tooling error (git unreadable → do not block).
//   • Fail-CLOSED only on a POSITIVE detection of a false claim.
//   • Monotonic: prose/research tasks that cite no hashes are unaffected and
//     keep their existing fail-open behavior.

import { execFileSync } from 'child_process';

/** Minimum meaningful artifact. Shorter than this is a status noise-word
 *  ("done", "ok", "fixed") rather than a report of what was produced. */
const MIN_OUTPUT_CHARS = 24;

/** Bare status words that are non-artifacts even when they clear the length bar. */
const NON_ARTIFACT_RE =
  /^(?:\W*(?:done|ok|okay|complete[d]?|finished|success(?:ful)?|yes|n\/a|nothing|no changes?)\W*)+$/i;

// A commit hash is only treated as a CLAIM when it sits next to commit-ish
// vocabulary. Bare 7-40 char hex is far too loose — task ids are themselves 8
// hex chars (e.g. b752dd4a), so an unanchored match would flag every task that
// merely quotes its own id.
const HASH_CLAIM_RE =
  /\b(?:commit(?:ted)?|sha|hash|revision|rev|merged?|landed|pushed|HEAD|main)\b[^\n]{0,48}?\b([0-9a-f]{7,40})\b/gi;

export interface EvidenceAssessment {
  /** false → a positive detection of a false/absent completion claim. */
  ok: boolean;
  /** Machine-readable reason; null when ok. */
  code: 'empty_output' | 'non_artifact_output' | 'phantom_commit' | null;
  /** Human-readable, re-dispatch-ready explanation; '' when ok. */
  reason: string;
  /** Commit hashes the output cited (post-filter). */
  citedHashes: string[];
  /** Cited hashes that do NOT exist in the local git object store. */
  phantomHashes: string[];
}

const PASS: EvidenceAssessment = { ok: true, code: null, reason: '', citedHashes: [], phantomHashes: [] };

/** Extract commit hashes the text CLAIMS to have produced.
 *  `excludeIds` filters out known non-commit identifiers (notably the task's own
 *  id, which is hex and would otherwise self-trigger the phantom check). */
export function extractCommitClaims(text: string, excludeIds: string[] = []): string[] {
  const exclude = new Set(excludeIds.filter(Boolean).map(s => s.toLowerCase()));
  const out = new Set<string>();
  HASH_CLAIM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HASH_CLAIM_RE.exec(text)) !== null) {
    const sha = m[1].toLowerCase();
    // Skip the task/session ids and anything that is all-digits (a number, not a sha).
    if (exclude.has(sha)) continue;
    if (/^\d+$/.test(sha)) continue;
    out.add(sha);
  }
  return [...out];
}

/** Which of `hashes` do NOT resolve to a commit in the local object store.
 *  Returns null when git itself is unusable — the caller must then fail-OPEN. */
export function findPhantomCommits(hashes: string[], cwd?: string): string[] | null {
  if (hashes.length === 0) return [];
  let root: string;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', timeout: 5000,
    }).trim();
    if (!root) return null;
  } catch {
    return null; // no repo / git broken → unverifiable → fail-open
  }
  const phantom: string[] = [];
  for (const sha of hashes) {
    try {
      // `cat-file -e <sha>^{commit}` exits non-zero when the object is absent or
      // is not a commit. This searches the whole object store, so a commit made
      // on any branch OR in any linked worktree still resolves.
      execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], {
        cwd: root, encoding: 'utf8', timeout: 5000, stdio: 'ignore',
      });
    } catch (err) {
      // Distinguish "object absent" (expected non-zero exit) from "git blew up"
      // (spawn failure / timeout) — only the former is evidence of a phantom.
      const e = err as NodeJS.ErrnoException & { status?: number | null };
      if (typeof e.status === 'number') phantom.push(sha);
      else return null; // tooling failure → unverifiable → fail-open
    }
  }
  return phantom;
}

/**
 * Assess whether a task's recorded output is adequate evidence of completion.
 *
 * @param output     the task's `output` column (the produced artifact)
 * @param excludeIds identifiers that must not be mistaken for commit hashes
 *                   (pass the task id, and the session id when known)
 */
export function assessCompletionEvidence(
  output: string | null | undefined,
  excludeIds: string[] = [],
): EvidenceAssessment {
  const text = (output ?? '').trim();

  if (text.length === 0) {
    return {
      ok: false,
      code: 'empty_output',
      reason:
        'No completion evidence: this task was marked complete with an EMPTY output field. ' +
        'A task cannot reach "done" without recording what was actually produced. ' +
        'Re-submit with an output that states something checkable — the commit hash(es) you ' +
        'landed, the files you changed, the command you ran and its result, or (if the correct ' +
        'outcome was genuinely no change) an explicit statement that nothing needed to change and why.',
      citedHashes: [], phantomHashes: [],
    };
  }

  if (text.length < MIN_OUTPUT_CHARS || NON_ARTIFACT_RE.test(text)) {
    return {
      ok: false,
      code: 'non_artifact_output',
      reason:
        `No completion evidence: the output ("${text.slice(0, 60)}") is a bare status word, not a ` +
        'report of work produced. Re-submit with something checkable — commit hash(es), changed ' +
        'files, or a command and its result.',
      citedHashes: [], phantomHashes: [],
    };
  }

  const cited = extractCommitClaims(text, excludeIds);
  const phantom = findPhantomCommits(cited);
  if (phantom === null) return { ...PASS, citedHashes: cited };  // git unreadable → fail-open
  if (phantom.length === 0) return { ...PASS, citedHashes: cited };

  return {
    ok: false,
    code: 'phantom_commit',
    reason:
      `Fabricated completion evidence: the output cites commit(s) ${phantom.join(', ')} that do NOT ` +
      'exist anywhere in this repository (verified with `git cat-file -e <sha>^{commit}`, which ' +
      'searches every branch and linked worktree). A commit hash that resolves nowhere means the ' +
      'described work was never actually committed. Either land the work for real and re-submit ' +
      'with the true hash, or correct the output to describe what was actually done.',
    citedHashes: cited,
    phantomHashes: phantom,
  };
}
