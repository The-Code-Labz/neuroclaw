import { Box, Text } from 'ink';
import { useThemeContext } from './ThemeProvider';

interface Props {
  cwd:         string;
  agentName:   string;
  agentRole:   string;
  host:        string;
  streaming:   boolean;
  stalled:     boolean;
  error:       string | null;
  toolCount:   number;
  sessionId?:  string;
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
  return usd >= 0.1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

function truncate(value: string, max: number): string {
  if (max <= 0) return '';
  if (value.length <= max) return value;
  if (max === 1) return '…';
  return value.slice(0, max - 1) + '…';
}

function abbrevSession(id?: string): string {
  if (!id) return 'new';
  return id.length <= 10 ? id : id.slice(0, 8);
}

type Status = 'connected' | 'stalled' | 'error';

export default function Footer({
  cwd, agentName, agentRole, host, streaming, stalled, error, toolCount, sessionId,
  tokensIn, tokensOut, costUsd, model, branch, dirty, yolo,
}: Props) {
  const { colors } = useThemeContext();
  const cols = process.stdout.columns ?? 80;
  const compact = cols < 80;
  const veryNarrow = cols < 60;
  const home = process.env.HOME ?? '';
  const display = home && cwd.startsWith(home) ? '~' + cwd.slice(home.length) : cwd;
  const status: Status = error ? 'error' : stalled ? 'stalled' : 'connected';
  const statusColor = status === 'error'
    ? colors.error
    : status === 'stalled'
      ? colors.warning
      : colors.success;
  const mode = yolo ? 'yolo' : 'safe';

  const leftBase = veryNarrow
    ? `@${agentName}`
    : `@${agentName}${agentRole ? ` (${agentRole})` : ''}`;
  const leftMeta = [
    mode,
    model,
    !compact ? host : undefined,
  ].filter(Boolean).join(' · ');
  const metrics = [
    tokensIn != null ? `${fmtTokens(tokensIn)}↑` : undefined,
    tokensOut != null ? `${fmtTokens(tokensOut)}↓` : undefined,
    costUsd != null ? fmtCost(costUsd) : undefined,
    toolCount > 0 ? `${toolCount}t` : undefined,
  ].filter(Boolean).join(' ');
  const leftFull = [
    leftBase,
    leftMeta,
    !compact ? metrics : undefined,
  ].filter(Boolean).join(' · ');

  const statusLabel = compact ? status : `${status}${streaming && status === 'connected' ? ' · streaming' : ''}`;
  const centerLabel = cols < 40 ? '' : truncate(statusLabel, compact ? 9 : 20);
  const centerWidth = 1 + (centerLabel ? centerLabel.length + 1 : 0);
  const git = branch ? `${branch}${dirty ? '*' : ''}` : 'no-git';
  const rightFull = compact
    ? `${abbrevSession(sessionId)} · ${git}`
    : `session ${abbrevSession(sessionId)} · ${git} · ${display}`;

  const gutter = compact ? 2 : 4;
  const available = Math.max(20, cols - 2);
  const minLeft = cols < 40 ? 4 : 8;
  const minRight = cols < 40 ? 6 : 12;
  let rightMax = Math.max(minRight, Math.min(rightFull.length, Math.floor(available * (compact ? 0.34 : 0.42))));
  let leftMax = available - rightMax - centerWidth - gutter;
  if (leftMax < minLeft) {
    rightMax = Math.max(minRight, rightMax - (minLeft - leftMax));
    leftMax = available - rightMax - centerWidth - gutter;
  }
  const left = truncate(leftFull, leftMax);
  const right = truncate(rightFull, rightMax);
  const dirtyIndex = right.indexOf('*');

  return (
    <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
      <Box>
        <Text color={colors.text}>{left}</Text>
      </Box>
      <Box>
        <Text color={statusColor}>● </Text>
        {centerLabel && <Text color={colors.textMuted}>{centerLabel}</Text>}
      </Box>
      <Box>
        {dirty && dirtyIndex >= 0 ? (
          <>
            <Text color={colors.textMuted}>{right.slice(0, dirtyIndex)}</Text>
            <Text color={colors.warning}>*</Text>
            <Text color={colors.textMuted}>{right.slice(dirtyIndex + 1)}</Text>
          </>
        ) : (
          <Text color={colors.textMuted}>{right}</Text>
        )}
      </Box>
    </Box>
  );
}
