/**
 * entry.jsx — NeuroClaw dashboard bundle entry point (Vite build)
 *
 * This file is the entry for `npm run build:dashboard`. It:
 * 1. Imports React/ReactDOM and exposes them as globals (window.React etc.)
 *    so that page components — which reference React.useState, React.useEffect,
 *    etc. without explicit imports — continue to work unchanged.
 * 2. Imports `marked` and `livekit-client` from npm (replacing CDN scripts).
 * 3. Imports all page modules in the exact order they appear as <script> tags
 *    in NeuroClaw.html, preserving the global assignment dependency chain
 *    (e.g. window.NC_DATA set in data.jsx before live-data.jsx reads it).
 */

import React from 'react';
import ReactDOM from 'react-dom/client';

// Make React available as a global so page components can call React.useState,
// React.useEffect, etc. without importing React themselves.
window.React    = React;
window.ReactDOM = ReactDOM;

// marked — used as window.marked.parse() in page-chat.jsx and page-docs.jsx
import * as markedModule from 'marked';
window.marked = markedModule;

// livekit-client — used as global `LivekitClient` in page-neuroroom.jsx
// (guarded with `typeof LivekitClient === 'undefined'` check so it's safe
// even if the import is empty or the room feature is unused)
import * as LivekitClient from 'livekit-client';
window.LivekitClient = LivekitClient;

// ── All page modules in original script-tag order ──────────────────────────
// Order matters: each module may read globals set by an earlier module.
import './src/icons.jsx';
import './src/data.jsx';
import './src/live-data.jsx';
import './src/shell.jsx';
import './src/page-overview.jsx';
import './src/page-chat.jsx';
import './src/page-agents.jsx';
import './src/page-canvas.jsx';
import './src/page-neurolab.jsx';
import './src/page-sentinel.jsx';
import './src/page-automation.jsx';
import './src/page-tasks.jsx';
import './src/page-sessions.jsx';
import './src/page-connect.jsx';
import './src/page-terminal.jsx';
import './src/page-memory.jsx';
import './src/page-vault.jsx';
import './src/page-dream.jsx';
import './src/page-hivemind.jsx';
import './src/page-comms.jsx';
import './src/page-channels.jsx';
import './src/page-mcp.jsx';
import './src/page-skills.jsx';
import './src/page-providers.jsx';
import './src/page-connections.jsx';
import './src/page-analytics.jsx';
import './src/page-usage.jsx';
import './src/page-logs.jsx';
import './src/page-health.jsx';
import './src/page-settings.jsx';
import './src/page-secrets.jsx';
import './src/page-docs.jsx';
import './src/page-approvals.jsx';
import './src/page-neuroroom.jsx';
import './tweaks-panel.jsx';
import './src/app.jsx';
