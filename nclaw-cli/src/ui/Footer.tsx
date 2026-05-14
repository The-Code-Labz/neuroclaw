import { Box, Text } from 'ink';
import { theme } from './theme';

interface Props {
  cwd:         string;
  agentName:   string;
  host:        string;
  streaming:   boolean;
  toolCount:   number;
  // Optional metadata — render only if defined.
  tokensIn?:   number;
  tokensOut?:  number;
  costUsd?:    number;
  model?:      string;
  branch?:     string;
  dirty?:      boolean;
  yolo?:       boolean;
}

function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtCost(usd: number): string {
  // Two decimal points for big costs, four for fractions of a cent.
  return usd >= 0.1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

export default function Footer({
  cwd, agentName, host, streaming, toolCount,
  tokensIn, tokensOut, costUsd, model, branch, dirty, yolo,
}: Props) {
  const home = process.env.HOME ?? '';
  const display = home && cwd.startsWith(home) ? '~' + cwd.slice(home.length) : cwd;
  const short = display.length > 40 ? '…' + display.slice(-39) : display;

  return (
    <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
      <Box>
        <Text color={theme.textMuted}>{short}</Text>
        {branch && (
          <>
            <Text color={theme.textMuted}>  ⎇ </Text>
            <Text color={dirty ? theme.warning : theme.textMuted}>
              {branch}{dirty ? '*' : ''}
            </Text>
          </>
        )}
      </Box>
      <Box>
        {model && (
          <>
            <Text color={theme.textMuted}>{model}</Text>
            <Text color={theme.textMuted}>  ·  </Text>
          </>
        )}
        {(tokensIn != null || tokensOut != null) && (
          <>
            {tokensIn  != null && <Text color={theme.textMuted}>{fmtTokens(tokensIn)}↑ </Text>}
            {tokensOut != null && <Text color={theme.textMuted}>{fmtTokens(tokensOut)}↓</Text>}
            <Text color={theme.textMuted}>  ·  </Text>
          </>
        )}
        {costUsd != null && (
          <>
            <Text color={theme.textMuted}>{fmtCost(costUsd)}</Text>
            <Text color={theme.textMuted}>  ·  </Text>
          </>
        )}
        <Text color={streaming ? theme.warning : theme.success}>● </Text>
        <Text color={theme.text}>{agentName}</Text>
        <Text color={theme.textMuted}>  ·  </Text>
        <Text color={theme.textMuted}>{host}</Text>
        {toolCount > 0 && (
          <>
            <Text color={theme.textMuted}>  ·  </Text>
            <Text color={theme.textMuted}>{toolCount} tool{toolCount === 1 ? '' : 's'}</Text>
          </>
        )}
        {yolo && (
          <>
            <Text color={theme.textMuted}>  ·  </Text>
            <Text color={theme.error} bold>🔥 YOLO</Text>
          </>
        )}
      </Box>
    </Box>
  );
}
