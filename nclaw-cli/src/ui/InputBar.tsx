import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { ConfirmResult } from '../confirm';

export type ConfirmRequest = {
  command: string;
  resolve: (r: ConfirmResult) => void;
};

interface Props {
  streaming:        boolean;
  pendingConfirm:   ConfirmRequest | null;
  pendingAgentPick: boolean;
  agentCount:       number;
  error:            string | null;
  onSubmit:         (text: string) => void;
  onConfirmResolve: (r: ConfirmResult) => void;
  onAgentPick:      () => void;
  onAgentSelected:  (n: number) => void;
  onScroll:         (dir: 'up' | 'down') => void;
  onExit:           () => void;
}

export default function InputBar({
  streaming, pendingConfirm, pendingAgentPick, agentCount,
  error, onSubmit, onConfirmResolve, onAgentPick, onAgentSelected,
  onScroll, onExit,
}: Props) {
  const [value,   setValue]   = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') { onExit(); return; }

    if (pendingConfirm) {
      const ch = input.toLowerCase();
      if (ch === 'y') { onConfirmResolve('yes');    return; }
      if (ch === 'a') { onConfirmResolve('always'); return; }
      if (ch === 'n' || key.return) { onConfirmResolve('no'); return; }
      return;
    }

    if (pendingAgentPick) {
      if (key.return) {
        const n = parseInt(value.trim(), 10);
        if (!isNaN(n) && n >= 1 && n <= agentCount) onAgentSelected(n);
        else onAgentSelected(0);
        setValue('');
        return;
      }
      if (key.backspace || key.delete) { setValue(v => v.slice(0, -1)); return; }
      if (/^\d$/.test(input)) { setValue(v => v + input); return; }
      return;
    }

    if (key.upArrow   && value === '' && !streaming) { onScroll('up');   return; }
    if (key.downArrow && value === '' && !streaming) { onScroll('down'); return; }

    if (key.upArrow) {
      const next = Math.min(histIdx + 1, history.length - 1);
      setHistIdx(next);
      setValue(history[next] ?? '');
      return;
    }
    if (key.downArrow) {
      const next = histIdx - 1;
      setHistIdx(next);
      setValue(next < 0 ? '' : (history[next] ?? ''));
      return;
    }

    if (key.return) {
      const text = value.trim();
      if (!text) return;
      if (text === '/agent') { onAgentPick(); setValue(''); setHistIdx(-1); return; }
      if (text === '/exit' || text === '/quit') { onExit(); return; }
      setHistory(h => [text, ...h].slice(0, 50));
      setHistIdx(-1);
      setValue('');
      onSubmit(text);
      return;
    }

    if (key.backspace || key.delete) { setValue(v => v.slice(0, -1)); return; }
    if (input && !key.ctrl && !key.meta) { setValue(v => v + input); }
  });

  if (pendingConfirm) {
    return (
      <Box paddingX={1} borderStyle="single" borderColor="yellow">
        <Text color="yellow">⚠ </Text>
        <Text dimColor>Run: </Text>
        <Text bold>{pendingConfirm.command.slice(0, 60)}</Text>
        <Text dimColor>  [y/a/N] </Text>
      </Box>
    );
  }

  if (pendingAgentPick) {
    return (
      <Box paddingX={1} borderStyle="single" borderColor="cyan">
        <Text dimColor>Select agent [1-{agentCount}]: </Text>
        <Text>{value}</Text>
        <Text color="blueBright">█</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {error && (
        <Box paddingX={1}>
          <Text color="red">✗ </Text>
          <Text dimColor>{error}</Text>
        </Box>
      )}
      <Box paddingX={1} borderStyle="single" borderColor="gray">
        <Text color="blueBright">{streaming ? '⏳' : '›'} </Text>
        <Text>{value}</Text>
        {!streaming && <Text color="blueBright">█</Text>}
        <Text dimColor>  {streaming ? 'working...' : '/agent · /quit · Ctrl+C'}</Text>
      </Box>
    </Box>
  );
}
