import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { generateToolSchemaSnapshot } from './__snapshots__/snapshot';

const baselinePath = path.join(__dirname, '__snapshots__', 'tool-schemas.baseline.json');

test('tool JSON schemas match the committed baseline (zod migration gate)', () => {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
  const live = generateToolSchemaSnapshot();

  // Same set of tools.
  assert.deepEqual(
    Object.keys(live).sort(),
    Object.keys(baseline).sort(),
    'tool set changed vs baseline',
  );

  // Per-tool deep equality, so a failure names the exact tool that drifted.
  for (const name of Object.keys(baseline)) {
    assert.deepEqual(
      live[name],
      baseline[name],
      `JSON Schema drift for tool "${name}"`,
    );
  }
});
