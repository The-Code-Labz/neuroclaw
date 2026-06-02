// Deterministic snapshot of every static tool's JSON Schema. This is the gate
// for the zod 3 -> 4 migration: zod-to-json-schema is pinned, so the output is
// expected byte-identical across the upgrade. Any diff is a real regression.
//
// Covers the 71 static `registry` tools + 3 META_TOOL_DEFS. The dynamic
// MCP-registry / MCP-backed-agent tools are intentionally excluded (DB-dependent);
// their only zod surface is the two passthrough schemas, asserted in the
// migration's passthrough task directly.

import { zodToJsonSchema } from 'zod-to-json-schema';
import { registry } from '../registry';
import { META_TOOL_DEFS } from '../meta-tools';

/** Map of snapshot-key -> JSON Schema, sorted by key for stable diffs. */
export function generateToolSchemaSnapshot(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const t of registry) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    out[t.name] = zodToJsonSchema(t.schema as any);
  }
  for (const [name, def] of Object.entries(META_TOOL_DEFS)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    out[`meta:${name}`] = zodToJsonSchema((def as { schema: unknown }).schema as any);
  }
  return Object.fromEntries(
    Object.keys(out).sort().map((k) => [k, out[k]]),
  );
}
