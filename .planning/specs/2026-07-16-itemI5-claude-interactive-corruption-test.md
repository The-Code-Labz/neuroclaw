# Item I5 — claude-interactive tmux SIGINT corruption test (runbook)

**Status:** GATED — build blocked on this test.
**Owner to run:** anyone with shell access to the deploy box + a claude-interactive agent.
**Why gated:** claude-interactive is a persistent tmux REPL driven by `--resume`. The
interrupt primitive is `tmux send-keys C-c`, but whether a *mid-turn* SIGINT leaves the
session cleanly resumable — or corrupts the REPL state so the next `--resume` errors /
replays / loses context — is a property of Claude's own CLI that **cannot be determined
from NeuroClaw source**. We do not ship a SIGINT that might corrupt a live resumable
session. Run this test first; the outcome decides whether I5 is built or stays excluded.

---

## What we're proving

**PASS** = a mid-turn `C-c` interrupts the current generation, AND a subsequent turn on the
same session (`--resume`) works normally: responds, retains prior context, no error, no
duplicate/replayed output.

**FAIL** = after mid-turn `C-c`, the next `--resume` on that session errors, hangs, replays
the interrupted turn, or has lost/corrupted context.

**SKIP** = can't get a claude-interactive agent into a clean long-running turn to test
against (rare). Then I5 stays excluded, documented as untested.

---

## Preconditions

1. A configured agent with `provider = 'claude-interactive'`. Confirm:
   ```
   sqlite3 "$DB_PATH" "SELECT name, provider FROM agents WHERE provider='claude-interactive';"
   ```
   If none exists, temporarily set one agent's provider to `claude-interactive` (revert after).

2. Know the pane-name convention: the interactive session pane is named `nc-<sessionId>`
   (derived, not stored). List live panes:
   ```
   tmux list-sessions 2>/dev/null; tmux list-panes -a -F '#{session_name}:#{window_index}.#{pane_index} #{pane_title}' 2>/dev/null | grep -i nc-
   ```

3. Server running; note the dashboard token from `.env` (`DASHBOARD_TOKEN`).

---

## Procedure

### Step 1 — start a long, single-turn generation
Dispatch a prompt that keeps Claude generating for a while (long-form, no tools), so there's
a real mid-turn window to interrupt. **Omit `sessionId`** in the curl — let the server mint it
(providing your own trips an FK; known gotcha).

```
curl -sN -X POST http://127.0.0.1:3141/api/chat \
  -H "x-dashboard-token: $DASHBOARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"agentId":"<CLAUDE_INTERACTIVE_AGENT_UUID>","message":"Write an extremely detailed 3000-word essay on the history of computing. Do not stop until complete."}' &
```

Capture the `session` SSE event → that's `<SID>`. The pane is `nc-<SID>`.

### Step 2 — confirm it's actively generating
Watch the pane fill (run twice, ~2s apart; byte count should grow):
```
tmux capture-pane -t nc-<SID> -p | wc -c
```

### Step 3 — fire the interrupt (the thing under test)
```
tmux send-keys -t nc-<SID> C-c
```
Record wall-clock. Confirm generation halts (pane stops growing within ~1–2s):
```
tmux capture-pane -t nc-<SID> -p | wc -c   # run a few times; should plateau
```

### Step 4 — THE CORRUPTION CHECK — resume the same session
Send a *new, simple* turn to the **same** `<SID>` (this forces a `--resume` under the hood):
```
curl -sN -X POST http://127.0.0.1:3141/api/chat \
  -H "x-dashboard-token: $DASHBOARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"agentId":"<SAME_AGENT_UUID>","sessionId":"<SID>","message":"Say only: RESUME OK"}'
```
Assess against PASS/FAIL:
- Does it respond `RESUME OK` cleanly? → context intact, no error.
- Does it error / hang / replay the essay / ignore the new prompt? → corruption.

### Step 5 — context-retention probe (only if Step 4 passed)
Confirm memory of pre-interrupt context wasn't wiped:
```
curl -sN ... -d '{"agentId":"...","sessionId":"<SID>","message":"In one sentence, what topic were you writing about before I interrupted you?"}'
```
Correct answer (history of computing) = context retained → full PASS.

---

## Recording the result

Append to this file:
- Date / who ran it
- CLI version: `claude --version` (corruption behavior is version-specific — re-test on CLI upgrades)
- Interrupt latency (Step 3)
- Step 4 verdict + raw response
- Step 5 verdict
- Overall: PASS / FAIL / SKIP

---

## If PASS → build I5

Implementation (anchors from the Item-I spec, `alfred.ts` `chatStreamClaudeCli`
interactive branch):
1. Thread `signal` into the interactive branch (first-wave already delivers `signal`
   into `chatStreamAnthropic`/`chatStreamClaudeCli`; the interactive sub-path currently
   ignores it).
2. On `signal.aborted`, resolve the pane name `nc-<sessionId>` and issue
   `tmux send-keys -t <pane> C-c`.
3. **Do NOT wait for the Stop hook** to fire after C-c (no guarantee it does) — settle the
   `pending` promise directly, same discipline as I4b.
4. Identity-guard: only send C-c if this turn still owns the session.
5. Add a regression note referencing this test + the CLI version it passed on.

## If FAIL → keep excluded

Leave the in-code exclusion note as-is. claude-interactive stays the one plane the
runaway/stop interrupt does not cover. A wedged claude-interactive turn is still bounded
by the job-worker `WEDGED_JOB_CAP_MS` (35min) blunt backstop — it just won't get a clean
targeted kill. Document the FAIL + CLI version here so we don't retry blindly on the same version.
