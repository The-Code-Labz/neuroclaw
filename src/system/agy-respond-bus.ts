// Completion bus for the agy tmux+webhook loop.
// The `respond` MCP tool (called by agy as its final action each turn) fires
// emitRespond(), which resolves a waitForRespond() Promise held by
// chatStreamAntigravityCli while it waits for agy to finish its turn.
//
// Keys are `runId` (preferred) or `sessionId::agentId` as a fallback.

import { EventEmitter } from 'events';

export interface RespondPayload {
  content:   string;
  sessionId: string | null;
  runId:     string | null;
  agentId:   string | null;
}

export const respondBus = new EventEmitter();
respondBus.setMaxListeners(200);

export function waitForRespond(key: string, timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      respondBus.removeListener(key, onRespond);
      reject(new Error(`agy respond timeout after ${timeoutMs}ms for key "${key}"`));
    }, timeoutMs);

    function onRespond(payload: RespondPayload) {
      clearTimeout(timer);
      resolve(payload.content);
    }

    respondBus.once(key, onRespond);
  });
}

export function emitRespond(key: string, payload: RespondPayload): void {
  respondBus.emit(key, payload);
  respondBus.emit('*', { key, ...payload });
}
