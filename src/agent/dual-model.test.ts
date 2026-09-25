/**
 * Dual-model write guard — Item H1.
 *
 * The property under test is NEGATIVE and therefore easy to ship broken: an
 * invalid (provider, local_model) pair must be REFUSED, not stored-and-ignored.
 * A guard that silently returns ok is indistinguishable from no guard at all
 * until someone notices their local model never ran — which is precisely the
 * TTS_PROVIDER / dead-local-flags failure mode this exists to prevent.
 *
 * Every assertion below was mutation-verified: the guard was broken deliberately
 * and each case confirmed to FAIL before being accepted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDualModelWrite,
  assertDualModelWrite,
  supportsDualModel,
  isHybridRouterEnabled,
  DUAL_MODEL_UNSUPPORTED_PROVIDERS,
  DUAL_MODEL_LOCAL_PROVIDERS,
} from './dual-model';

/** Run fn with HYBRID_ROUTER_ENABLED forced, then restore. */
function withRouter<T>(enabled: boolean, fn: () => T): T {
  const prev = process.env.HYBRID_ROUTER_ENABLED;
  process.env.HYBRID_ROUTER_ENABLED = enabled ? 'true' : 'false';
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.HYBRID_ROUTER_ENABLED;
    else process.env.HYBRID_ROUTER_ENABLED = prev;
  }
}

// ── Default posture ─────────────────────────────────────────────────────────

test('router is OFF unless explicitly set to "true"', () => {
  withRouter(false, () => assert.equal(isHybridRouterEnabled(), false));
  const prev = process.env.HYBRID_ROUTER_ENABLED;
  delete process.env.HYBRID_ROUTER_ENABLED;
  try {
    assert.equal(isHybridRouterEnabled(), false, 'unset must be OFF');
  } finally { if (prev !== undefined) process.env.HYBRID_ROUTER_ENABLED = prev; }

  // Truthy-but-not-"true" strings must NOT enable it. `Boolean('1')` is true, so
  // a sloppy read would flip the router on for '1'/'yes' and ship a live router
  // to anyone who typed the flag wrong.
  for (const v of ['1', 'yes', 'TRUE', 'on']) {
    process.env.HYBRID_ROUTER_ENABLED = v;
    assert.equal(isHybridRouterEnabled(), false, `"${v}" must not enable the router`);
  }
  if (prev === undefined) delete process.env.HYBRID_ROUTER_ENABLED;
  else process.env.HYBRID_ROUTER_ENABLED = prev;
});

test('with the router OFF, setting a local model is refused', () => {
  withRouter(false, () => {
    const v = checkDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: 'litellm' });
    assert.equal(v.ok, false);
    assert.equal(v.ok === false && v.code, 'router_disabled');
  });
});

// ── Clearing must ALWAYS be permitted ───────────────────────────────────────
// An agent must never be strandable in a state it cannot be taken out of —
// including after the flag flips off, or on a provider the guard now refuses.

test('clearing local_model is allowed even with the router OFF', () => {
  withRouter(false, () => {
    assert.equal(checkDualModelWrite({ provider: 'anthropic', localModel: null }).ok, true);
    assert.equal(checkDualModelWrite({ provider: 'anthropic', localModel: '' }).ok, true);
    assert.equal(checkDualModelWrite({ provider: 'anthropic', localModel: '   ' }).ok, true, 'whitespace is a clear');
  });
});

test('clearing is allowed even on an UNSUPPORTED provider', () => {
  withRouter(true, () => {
    for (const p of DUAL_MODEL_UNSUPPORTED_PROVIDERS) {
      assert.equal(checkDualModelWrite({ provider: p, localModel: null }).ok, true, `${p} must be clearable`);
    }
  });
});

// ── The bypass planes ───────────────────────────────────────────────────────

test('every bypass plane is refused a local model', () => {
  withRouter(true, () => {
    for (const p of DUAL_MODEL_UNSUPPORTED_PROVIDERS) {
      const v = checkDualModelWrite({ provider: p, localModel: 'gpt-oss-20b', localProvider: 'litellm' });
      assert.equal(v.ok, false, `${p} must be refused`);
      assert.equal(v.ok === false && v.code, 'provider_unsupported');
      assert.match(v.ok === false ? v.reason : '', /discarded at dispatch/,
        'refusal must say WHY, not just "no"');
    }
  });
});

test('supportsDualModel: hook-honouring planes pass, bypass planes fail', () => {
  for (const p of ['anthropic', 'minimax', 'kimi', 'litellm', 'voidai', 'openrouter', 'hermes']) {
    assert.equal(supportsDualModel(p), true, `${p} should support dual-model`);
  }
  for (const p of DUAL_MODEL_UNSUPPORTED_PROVIDERS) {
    assert.equal(supportsDualModel(p), false, `${p} should NOT support dual-model`);
  }
  assert.equal(supportsDualModel(null), false, 'null provider is not supported');
  assert.equal(supportsDualModel(''), false, 'empty provider is not supported');
  assert.equal(supportsDualModel(' codex '), false, 'whitespace must not defeat the check');
});

// ── The local half ──────────────────────────────────────────────────────────

test('a local model with no local_provider is refused', () => {
  withRouter(true, () => {
    const v = checkDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: null });
    assert.equal(v.ok, false);
    assert.equal(v.ok === false && v.code, 'missing_local_provider');
  });
});

test('an unknown local_provider is refused', () => {
  withRouter(true, () => {
    const v = checkDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: 'openai' });
    assert.equal(v.ok, false);
    assert.equal(v.ok === false && v.code, 'unsupported_local_provider');
  });
});

test('every supported local provider is accepted on a supported plane', () => {
  withRouter(true, () => {
    for (const lp of DUAL_MODEL_LOCAL_PROVIDERS) {
      assert.equal(
        checkDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: lp }).ok,
        true, `${lp} should be a valid local lane`);
    }
  });
});

// ── The pair-not-field rule (the subtle one) ────────────────────────────────

test('a valid local pair becomes invalid when the CLOUD provider moves to a bypass plane', () => {
  withRouter(true, () => {
    // Valid today…
    assert.equal(
      checkDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: 'litellm' }).ok,
      true);
    // …and the SAME local half must be refused once the cloud half moves to codex.
    // This is the case a field-by-field guard misses: local_model isn't changing,
    // so a naive check never re-runs and the row silently orphans.
    const v = checkDualModelWrite({ provider: 'codex', localModel: 'gpt-oss-20b', localProvider: 'litellm' });
    assert.equal(v.ok, false, 'moving the cloud half to a bypass plane must invalidate the pair');
    assert.equal(v.ok === false && v.code, 'provider_unsupported');
  });
});

// ── Throwing wrapper ────────────────────────────────────────────────────────

test('assertDualModelWrite throws with a machine-readable code, and is silent when valid', () => {
  withRouter(true, () => {
    assert.throws(
      () => assertDualModelWrite({ provider: 'codex', localModel: 'x', localProvider: 'litellm' }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'provider_unsupported');
        assert.ok(err.message.length > 20, 'must carry an actionable reason, not a bare code');
        return true;
      });
    assert.doesNotThrow(
      () => assertDualModelWrite({ provider: 'anthropic', localModel: 'gpt-oss-20b', localProvider: 'litellm' }));
    assert.doesNotThrow(
      () => assertDualModelWrite({ provider: 'codex', localModel: null }), 'clearing never throws');
  });
});

// ---------------------------------------------------------------------------
// [ASAGI review] `mcp` was missing from the unsupported list.
// chatStreamMcp() receives the agentRecord and NO resolved model; its own
// comment states behaviour is "fully owned by the remote process". A local_model
// there is stored, rendered in the UI, and never consulted — the exact defect
// this guard exists to prevent.
// ---------------------------------------------------------------------------
test('[ASAGI] mcp provider is refused — it never receives a resolved model', () => {
  process.env.HYBRID_ROUTER_ENABLED = 'true';
  const v = checkDualModelWrite({
    provider: 'mcp',
    localModel: 'gpt-oss-20b',
    localProvider: 'litellm',
  });
  assert.equal(v.ok, false);
  assert.equal((v as { code: string }).code, 'provider_unsupported');
});

test('[ASAGI] mcp appears in the exported unsupported list', () => {
  assert.ok(
    (DUAL_MODEL_UNSUPPORTED_PROVIDERS as readonly string[]).includes('mcp'),
    'mcp must be listed so the UI hides the picker rather than offering a dead control',
  );
});

test('[ASAGI] clearing is still permitted on mcp — never strand a row', () => {
  const v = checkDualModelWrite({ provider: 'mcp', localModel: null, localProvider: null });
  assert.equal(v.ok, true, 'an mcp agent that somehow holds a local_model must be clearable');
});
