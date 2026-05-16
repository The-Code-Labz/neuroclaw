# Broker Secret Injection — Phase 4: Discovery & Awareness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let agents *discover* the broker secrets they are scoped to (a `secrets_list` tool) and be passively *aware* of them (a system-prompt block) — names and metadata only, never values.

**Architecture:** A new ungated `secrets_list` tool returns `listAccessible(ctx.agentId)` — scope-filtered `SecretMeta[]`, optionally filtered by service. A new tiny module `src/agent/secretsBlock.ts` renders the same scoped metadata into a compact prompt block; `alfred.ts` appends it to the system prompt at each of its four local-LLM prompt-assembly sites, exactly as it already appends the memory block.

**Tech Stack:** TypeScript, zod (tool schemas), the in-house broker test runner (`tests/broker/run-all.ts`, run via `npm run test:broker`).

**Spec:** `docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md` (rev 3), Layer B (`secrets_list`) + Layer C (prompt awareness block).

---

## Reality check & scope decisions (read before starting)

- **`ToolDef.secrets?: SecretSpec[]` (spec Component 4) is dropped from this phase.** The spec adds an optional `secrets` declaration field to tool definitions so the awareness block can cross-reference "which tool consumes which secret". But on the current `main` **no in-process tool statically declares a credential need** — `bash_run` takes secret names as *runtime args*, not a static declaration, and the n8n tools the spec imagined do not exist (Phase 3 was deferred for exactly this reason). An optional `ToolDef` field with zero populated instances and nothing reading it is dead code. It is omitted here; it should be added together with the first tool that would populate it.
- **`buildSecretsBlock` lives in its own module** (`src/agent/secretsBlock.ts`), not inline in `alfred.ts` as the spec's wording (`buildSecretsBlock(agentName): string`) implies. Reasons: (1) `listAccessible` is async, so the function must be `async` — it cannot be a sync string builder; (2) a standalone module is unit-testable by the broker test runner, whereas `alfred.ts` is not importable there (it transitively pulls `sub-agent-runner.ts`, which imports the untracked-and-missing `../agent/gemini-client`).
- **The function takes `agentId`, not `agentName`.** `listAccessible(agentId)` is the public Phase 1 wrapper; it does the agent→prefix mapping internally. `agentId` is in scope at every `alfred.ts` call site.

## Pre-existing baseline (the worktree is NOT tsc-clean)

`main` carries pre-existing `tsc` errors from unrelated half-merged work. After Phase 2 the count is **47**. Per-file baseline relevant here: `src/tools/registry.ts` = 6 errors, `src/agent/alfred.ts` = 1 error, `src/tools/schemas.ts` = 0.

- **Verification gate for this plan:** `npm run test:broker` stays green, and `npx tsc --noEmit` total error count stays at **exactly 47** — this phase adds zero errors. The new file `src/agent/secretsBlock.ts` and the modified `schemas.ts` must be tsc-clean; the error counts inside `registry.ts` (6) and `alfred.ts` (1) must not rise.
- The untracked `src/system/notification-events.ts` stays uncommitted. `git add -f` only the exact files each task touches.

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/tools/schemas.ts` | `secretsListShape` / `secretsListSchema` — the `secrets_list` tool's zod schema | **Modify** |
| `src/tools/registry.ts` | `secrets_list` tool definition; import `listAccessible` | **Modify** |
| `src/agent/secretsBlock.ts` | `buildSecretsBlock(agentId)` — renders the scoped-secrets awareness block | **Create** |
| `src/agent/alfred.ts` | append `buildSecretsBlock` output to the system prompt at all four prompt-assembly sites | **Modify** |
| `tests/broker/run-all.ts` | `secretsListSchema` test + `buildSecretsBlock` rendering tests | **Modify** |

**Key facts (verified against the codebase):**
- `listAccessible(agentId: string | null): Promise<SecretMeta[]>` (`src/broker/agentSecrets.ts:294`). `SecretMeta = { name, scope, service, type, notes, tags }` — **no `value` field**, by type. `listAccessible` is degraded-safe: on storage error it returns `[]` and never throws (it delegates to `listAccessibleForName`, which catches).
- The no-value guarantee is already test-covered at the source: the Phase 1 suite `agentSecrets — listAccessible & envBundle` asserts the response shape has no `value` key.
- A `ToolDef` (`src/tools/registry.ts:70`) has `name`, `description`, `schema`, `shape`, optional `gate`, `handler`, optional `externalSurface`. A tool with **no `gate`** is available to all agents. Handler signature: `(args, ctx) => Promise<unknown>`; `ctx.agentId` is the calling agent.
- `src/tools/schemas.ts` exports zod shapes/schemas; the registry imports them as `import * as S from './schemas'`.
- `alfred.ts` assembles the system prompt at four sites, each appending an awaited `memoryBlock` the same way. Two append shapes exist: the OpenAI path mutates `history[0]` (`history[0] = { role: 'system', content: history[0].content + block }`), the other three append to a `let activeSystemPrompt` string (`activeSystemPrompt += block`). `buildSecretsBlock` is appended at each, immediately after the `memoryBlock` append.
- The broker test runner can safely import `src/agent/secretsBlock.ts` (it only imports `../broker/agentSecrets`) and `src/tools/schemas.ts`. It must **not** import `src/tools/registry.ts` or `src/agent/alfred.ts` (transitive missing-module crash).
- New test suites are inserted immediately before the `// ── Result summary ──` block in `tests/broker/run-all.ts`. The runner already imports `setStorage` + `type SecretStorage`; each suite re-declares its own `fakeStorage`.

---

## Task 1: `secrets_list` discovery tool

**Files:**
- Modify: `src/tools/schemas.ts`
- Modify: `src/tools/registry.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { secretsListSchema } from '../../src/tools/schemas';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('secrets_list schema', async () => {
    await it('accepts an optional service filter', () => {
      const r = secretsListSchema.parse({ service: 'N8N' });
      assert.equal(r.service, 'N8N');
    });

    await it('service is optional', () => {
      const r = secretsListSchema.parse({});
      assert.equal(r.service, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `secretsListSchema` is not exported from `src/tools/schemas.ts`.

- [ ] **Step 3: Write minimal implementation**

**3a.** In `src/tools/schemas.ts`, add (place it near the other tool schemas, e.g. directly after the `fsSearchSchema` block):

```ts
export const secretsListShape = {
  service: z.string().optional()
    .describe('Optional service filter, e.g. "N8N" or "GH" — matched case-insensitively.'),
};
export const secretsListSchema = z.object(secretsListShape);
```

**3b.** In `src/tools/registry.ts`, add an import for `listAccessible` alongside the other `../broker` / `../system` imports near the top of the file:

```ts
import { listAccessible } from '../broker/agentSecrets';
```

**3c.** In `src/tools/registry.ts`, add this tool definition to the `tools` array. Place it immediately after the `bash_run` tool entry (the exec group):

```ts
  {
    name:        'secrets_list',
    description: 'List the broker secrets you are scoped to — names and metadata only, never values. To use one in a shell command, pass its name in bash_run\'s `secrets` argument; credential-aware tools resolve them for you automatically. You never see or handle the secret value. Optionally filter by service.',
    schema:      S.secretsListSchema,
    shape:       S.secretsListShape,
    handler: async (args, ctx) => {
      const metas = await listAccessible(ctx.agentId ?? null);
      const service = args.service?.trim().toUpperCase();
      const filtered = service ? metas.filter((m) => m.service === service) : metas;
      return { count: filtered.length, secrets: filtered };
    },
  },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — both `secrets_list schema` tests show `✓`.

- [ ] **Step 5: Type check**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` (unchanged).
Run: `npx tsc --noEmit 2>&1 | grep -E 'schemas.ts|registry.ts'`
Expected: the same 6 pre-existing `registry.ts` errors as before this task and **no** `schemas.ts` error. No new error, no error referencing `secrets_list` / `secretsList`. (Compare against the baseline: `registry.ts` lines 331, 332, 1723, 1724, 1745, 1746.)

- [ ] **Step 6: Commit**

```bash
git add -f src/tools/schemas.ts src/tools/registry.ts tests/broker/run-all.ts
git commit -m "feat(broker): secrets_list tool — agents discover their scoped secrets"
```

**Note on test coverage:** only the schema is unit-tested here. The handler is a 3-line composition of `listAccessible` (Phase-1-tested, including the no-`value`-key guarantee) and a trivial case-insensitive `.filter`. It cannot be unit-tested in the broker runner because importing `registry.ts` transitively crashes the runner (missing `../agent/gemini-client`). The handler is verified by `tsc` and the manual check in "Phase 4 Done".

---

## Task 2: `buildSecretsBlock` prompt awareness block

**Files:**
- Create: `src/agent/secretsBlock.ts`
- Modify: `src/agent/alfred.ts` (four prompt-assembly sites)
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { buildSecretsBlock } from '../../src/agent/secretsBlock';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('secretsBlock — buildSecretsBlock', async () => {
    const fakeStorage = (names: string[]): SecretStorage => ({
      async list() {
        return names.map((name) => ({
          name, tags: [], notes: `notes for ${name}`, createdAt: '', updatedAt: '',
        }));
      },
      async getValue() { return null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('returns an empty string when the agent has no scoped secrets', async () => {
      setStorage(fakeStorage([]));
      assert.equal(await buildSecretsBlock(null), '');
    });

    await it('renders each scoped secret name with service/type and notes', async () => {
      setStorage(fakeStorage(['SHARED_N8N_KEY', 'SHARED_GH_TOKEN']));
      const block = await buildSecretsBlock(null);
      assert.ok(block.includes('SHARED_N8N_KEY'));
      assert.ok(block.includes('(N8N/KEY)'));
      assert.ok(block.includes('SHARED_GH_TOKEN'));
      assert.ok(block.includes('(GH/TOKEN)'));
      assert.ok(block.includes('notes for SHARED_N8N_KEY'));
      // it tells the agent how to use them and that values are never shown
      assert.ok(block.toLowerCase().includes('bash_run'));
      assert.ok(block.toLowerCase().includes('never'));
    });

    await it('caps the list at 30 entries with an overflow line', async () => {
      const many = Array.from({ length: 42 }, (_, i) => `SHARED_SVC${i}_KEY`);
      setStorage(fakeStorage(many));
      const block = await buildSecretsBlock(null);
      // 30 rendered "- " bullet lines, no more
      assert.equal(block.split('\n').filter((l) => l.startsWith('- ')).length, 30);
      assert.ok(block.includes('12 more'));               // 42 - 30
      assert.ok(block.includes('secrets_list'));
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `tsx` cannot resolve `../../src/agent/secretsBlock` (module does not exist yet).

- [ ] **Step 3: Write minimal implementation**

Create `src/agent/secretsBlock.ts`:

```ts
/**
 * agent/secretsBlock.ts — prompt awareness block (spec Layer C).
 *
 * Renders the broker secrets a given agent is scoped to into a compact
 * system-prompt section: names + service/type + notes, never values.
 * Appended to the system prompt each turn by the alfred.ts prompt builders.
 *
 * See docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md
 */
import { listAccessible } from '../broker/agentSecrets';

/** Max secret rows rendered inline before collapsing to an overflow line. */
const MAX_ROWS = 30;

/**
 * Build the scoped-secrets awareness block for `agentId`. Returns '' when the
 * agent has no scoped secrets (or broker storage is unavailable — `listAccessible`
 * is degraded-safe and returns []). Names + metadata only; never values.
 */
export async function buildSecretsBlock(agentId: string | null): Promise<string> {
  const metas = await listAccessible(agentId);
  if (metas.length === 0) return '';

  const shown = metas.slice(0, MAX_ROWS);
  const rows = shown.map((m) => {
    const note = m.notes?.trim() ? ` — ${m.notes.trim()}` : '';
    return `- ${m.name} (${m.service}/${m.type})${note}`;
  });

  let block =
    '\n\n---\nBroker secrets you are scoped to (names only — values are never shown to you):\n' +
    rows.join('\n');
  if (metas.length > MAX_ROWS) {
    block += `\n…and ${metas.length - MAX_ROWS} more — call the \`secrets_list\` tool to see them all.`;
  }
  block +=
    '\nTo use one in a shell command, pass its name in `bash_run`\'s `secrets` argument; ' +
    'credential-aware tools resolve them automatically. You never see or handle the value.';
  return block;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all three `secretsBlock — buildSecretsBlock` tests show `✓`.

- [ ] **Step 5: Wire `buildSecretsBlock` into `alfred.ts`**

**5a.** Add the import alongside the other `alfred.ts` imports (near `import { buildMemoryContextBlock } from '../memory/memory-tools';`):

```ts
import { buildSecretsBlock } from './secretsBlock';
```

**5b.** `alfred.ts` assembles the system prompt at **four** sites, each ending with a `memoryBlock` append. At each site, add a `buildSecretsBlock` append immediately after the existing `memoryBlock` append, using the SAME shape as that site's `memoryBlock` append.

**Site 1 — the OpenAI path** (the `memoryBlock` append mutates `history[0]`). Find:

```ts
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + memoryBlock };
  }
```

Insert directly after it:

```ts
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + secretsBlock };
  }
```

**Sites 2, 3, 4 — the three `activeSystemPrompt` paths.** Each has:

```ts
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
```

Insert directly after each of the three:

```ts
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
```

There are exactly four `memoryBlock` append blocks in `alfred.ts` (one site-1 shape, three site-2 shape). Add a `secretsBlock` append after every one — four insertions total. Each site is a separate function, so the `const secretsBlock` / `const memoryBlock` names do not collide. Do not modify anything else.

- [ ] **Step 6: Type check**

Run: `npm run test:broker`
Expected: still green — `Broker tests: N passed, 0 failed` (N = the count after Task 1 + the 3 new `secretsBlock` tests).

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` (unchanged).
Run: `npx tsc --noEmit 2>&1 | grep -E 'secretsBlock|alfred.ts'`
Expected: **no** `secretsBlock.ts` error; `alfred.ts` shows only its **1** pre-existing error (the same one as the baseline — verify the count is still 1, not 2+). If `alfred.ts` shows more than 1 error, a wiring mistake was introduced — fix it before committing.

- [ ] **Step 7: Commit**

```bash
git add -f src/agent/secretsBlock.ts src/agent/alfred.ts tests/broker/run-all.ts
git commit -m "feat(broker): buildSecretsBlock — per-agent scoped-secret prompt awareness"
```

---

## Phase 4 Done — Definition

After Task 2: every local-LLM agent's system prompt carries a compact list of the broker secrets it is scoped to (names + service/type + notes, never values), and any agent can call the `secrets_list` tool to query the same metadata on demand with an optional service filter. `npm run test:broker` is green; `npx tsc --noEmit` is unchanged at 47 errors.

**Manual verification (not automatable in the broker runner):** start the app (`npm run dev` or the dashboard), have an agent that is scoped to at least one broker secret take a turn, and confirm (a) the system prompt contains the "Broker secrets you are scoped to" block, and (b) calling `secrets_list` returns the metadata with no `value` field. An agent scoped to no secrets shows no block — confirm that too.

## Self-Review

- **Spec coverage (Phase 4 scope):** Layer B `secrets_list` tool over `listAccessible`, optional `service` filter, metadata-only (Task 1) ✓; the no-`value` guarantee is enforced by `listAccessible`'s `SecretMeta[]` return type and test-covered at the source in Phase 1 (cited, not duplicated) ✓; Layer C `buildSecretsBlock` rendering names/service/type/notes, ~30-entry cap with a "+N more" overflow line, appended to the system prompt each turn for local LLM agents (Task 2) ✓. Component 4 (`ToolDef.secrets?`) is explicitly dropped — see Reality check.
- **Placeholders:** none — every step has complete code and an exact command.
- **Type consistency:** `secretsListShape`/`secretsListSchema` (Task 1) are referenced as `S.secretsListSchema`/`S.secretsListShape` in the registry entry. `buildSecretsBlock(agentId: string | null)` (Task 2) is called as `buildSecretsBlock(agentId ?? null)` at all four `alfred.ts` sites. `SecretMeta` fields used in rendering (`name`, `service`, `type`, `notes`) match the Phase 1 interface.
- **Verification gate:** broker tests green + `tsc` error count flat at 47 + per-file error counts in `registry.ts` (6) and `alfred.ts` (1) unchanged — a precise gate against the pre-existing broken baseline.
