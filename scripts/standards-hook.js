#!/usr/bin/env node
'use strict';

/**
 * Indexed Standards Library hook
 *
 * Reads standards/index.yml, loads the always-on core, and tag-matches
 * optional standards against the user's prompt using Jaccard similarity.
 * Emits the selected standards as additionalContext.
 *
 * Fail-safe: any error/timeout/parse failure → emit the always-on core only.
 * The full monolithic backup lives at standards/_full.md for reference and
 * can be emitted if it ever fits under Claude Code's hook-output cap.
 */

const fs   = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const STANDARDS_DIR = path.join(PROJECT_DIR, 'standards');
const INDEX_PATH = path.join(STANDARDS_DIR, 'index.yml');

// Jaccard threshold for optional standards. Tuned low intentionally:
// we prefer returning a relevant standard over missing one.
const MATCH_THRESHOLD = 0.05;
const MAX_MATCHED = 4;
const OUTPUT_CAP = 9500; // leave headroom under Claude Code's 10k cap

// ---------------------------------------------------------------------------
// Jaccard matching (reuses pattern from src/skills/collisions.ts:48-51)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has',
  'have', 'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the',
  'this', 'to', 'use', 'used', 'using', 'when', 'with', 'will', 'should',
  'you', 'your', 'user', 'users', 'asks', 'ask', 'wants', 'want', 'needs',
  'need', 'i', 'we', 'they', 'task', 'tasks', 'the', 'can', 'me', 'my',
]);

function tokenize(text) {
  const out = new Set();
  if (!text) return out;
  const words = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const w of words) {
    if (w.length < 3) continue;
    if (STOPWORDS.has(w)) continue;
    out.add(w);
  }
  return out;
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// ---------------------------------------------------------------------------
// YAML parsing — minimal parser for the controlled index.yml shape
// ---------------------------------------------------------------------------

function parseIndexYaml(raw) {
  const lines = raw.split(/\r?\n/);
  const result = { version: 1, standards: [] };
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;

    if (trimmed.startsWith('- ')) {
      current = {};
      result.standards.push(current);
      const kv = trimmed.slice(2).trim();
      parseKeyValue(current, kv);
    } else if (indent >= 2 && current && trimmed.includes(':')) {
      parseKeyValue(current, trimmed);
    } else if (trimmed.includes(':')) {
      parseKeyValue(result, trimmed);
    }
  }

  return result;
}

function parseKeyValue(obj, s) {
  const idx = s.indexOf(':');
  if (idx === -1) return;
  const key = s.slice(0, idx).trim();
  let val = s.slice(idx + 1).trim();
  if (val.startsWith('[') && val.endsWith(']')) {
    val = val.slice(1, -1).split(',').map(v => v.trim()).filter(Boolean);
  } else if (val === 'true') {
    val = true;
  } else if (val === 'false') {
    val = false;
  }
  obj[key] = val;
}

// ---------------------------------------------------------------------------
// File loading
// ---------------------------------------------------------------------------

function readFileSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (_) {
    return null;
  }
}

function loadCoreStandards() {
  const core = [];
  const worktree = readFileSafe(path.join(STANDARDS_DIR, 'core-worktree.md'));
  const tasks = readFileSafe(path.join(STANDARDS_DIR, 'core-tasks.md'));
  if (worktree) core.push(worktree);
  if (tasks) core.push(tasks);
  return core;
}

function buildContext(selectedPaths) {
  const parts = [];
  for (const p of selectedPaths) {
    const abs = path.isAbsolute(p) ? p : path.join(PROJECT_DIR, p);
    const text = readFileSafe(abs);
    if (text) parts.push(text);
  }
  return parts.join('\n\n---\n\n');
}

function emit(context, fallback) {
  const text = context || fallback || '';
  const trimmed = text.length > OUTPUT_CAP
    ? text.slice(0, OUTPUT_CAP) + '\n\n[standards hook: output truncated to fit hook cap]'
    : text;
  process.stdout.write(JSON.stringify({
    continue: true,
    suppressOutput: true,
    additionalContext: trimmed,
  }));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  const fallbackCore = loadCoreStandards().join('\n\n---\n\n');

  let eventName = 'SessionStart';
  let userPrompt = '';
  try {
    const payload = JSON.parse(raw || '{}');
    eventName = payload.hook_event_name || eventName;
    userPrompt = payload.user_prompt || '';
  } catch (_) {
    // stdin wasn't valid JSON — proceed with defaults and rely on file system
  }

  try {
    const indexRaw = readFileSafe(INDEX_PATH);
    if (!indexRaw) {
      throw new Error('standards/index.yml not found');
    }

    let index;
    try {
      const yaml = require('yaml');
      index = yaml.parse(indexRaw);
    } catch (_) {
      index = parseIndexYaml(indexRaw);
    }

    const standards = Array.isArray(index.standards) ? index.standards : [];
    const selectedPaths = [];
    const promptTokens = tokenize(userPrompt);

    for (const std of standards) {
      if (!std || !std.path) continue;

      if (std.always_on) {
        selectedPaths.push(std.path);
        continue;
      }

      if (eventName === 'UserPromptSubmit' && promptTokens.size > 0) {
        const tagText = (std.tags || []).join(' ');
        const tagTokens = tokenize(tagText);
        const sim = jaccard(promptTokens, tagTokens);
        if (sim >= MATCH_THRESHOLD) {
          selectedPaths.push({ path: std.path, sim });
        }
      }
    }

    // Sort optional matches by similarity desc and cap count
    const optional = selectedPaths
      .filter(x => typeof x === 'object')
      .sort((a, b) => b.sim - a.sim)
      .slice(0, MAX_MATCHED)
      .map(x => x.path);

    const alwaysOn = selectedPaths.filter(x => typeof x === 'string');

    // On UserPromptSubmit we still re-emit the core so it stays attached even
    // if CLAUDE.md is trimmed to core-only. On SessionStart we emit core only.
    const finalPaths = eventName === 'UserPromptSubmit'
      ? [...alwaysOn, ...optional]
      : alwaysOn;

    const context = buildContext(finalPaths);
    emit(context, fallbackCore);
  } catch (err) {
    process.stderr.write(`[standards-hook] fail-safe triggered: ${err.message}\n`);
    emit(fallbackCore, '');
  }
}

main().catch((err) => {
  process.stderr.write(`[standards-hook] unexpected error: ${err.message}\n`);
  try {
    const fallbackCore = loadCoreStandards().join('\n\n---\n\n');
    emit(fallbackCore, '');
  } catch (_) {
    process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true, additionalContext: '' }));
  }
});
