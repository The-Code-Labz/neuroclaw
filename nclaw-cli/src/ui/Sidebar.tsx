import { Box, Text } from 'ink';
import type { RemoteAgent } from '../remote';

export type ToolEntry = {
  tool:          string;
  toolCallId?:   string;
  label:         string;
  status:        'running' | 'done' | 'error';
  durationMs?:   number;
};

interface Props {
  currentAgent: RemoteAgent;
  toolLog:      ToolEntry[];
  agents:       RemoteAgent[];
  sessionId:    string | undefined;
  host:         string;
}

const W = 22;

function SectionHeader({ label }: { label: string }) {
  return (
    <Box marginTop={1}>
      <Text color="blueBright" bold>{label.toUpperCase()}</Text>
    </Box>
  );
}

export default function Sidebar({ currentAgent, toolLog, agents, sessionId, host }: Props) {
  const inactive = agents.filter(a => a.status !== 'active' && a.id !== currentAgent.id);

  return (
    <Box flexDirection="column" width={W} paddingLeft={1} borderStyle="single" borderColor="gray">
      <SectionHeader label="Agent" />
      <Box>
        <Text color="green">● </Text>
        <Text bold color="cyanBright">{currentAgent.name.slice(0, W - 4)}</Text>
      </Box>
      <Box>
        <Text dimColor>  {currentAgent.role.slice(0, W - 4)}</Text>
      </Box>

      <SectionHeader label="Recent tools" />
      {toolLog.length === 0 && <Text dimColor>  —</Text>}
      {toolLog.slice(-8).map((t, i) => {
        const icon  = t.status === 'running' ? '⏳' : t.status === 'done' ? '✓' : '✗';
        const color = t.status === 'running' ? 'yellow' : t.status === 'done' ? 'green' : 'red';
        const dur   = t.durationMs != null ? ` ${(t.durationMs / 1000).toFixed(1)}s` : '';
        return (
          <Box key={i} flexDirection="column">
            <Box>
              <Text color="yellow">◆ </Text>
              <Text dimColor>{t.tool.slice(0, W - 4)}</Text>
            </Box>
            <Box>
              <Text dimColor>  {t.label.slice(0, 14)}{dur} </Text>
              <Text color={color}>{icon}</Text>
            </Box>
          </Box>
        );
      })}

      <SectionHeader label="Team" />
      {inactive.length === 0 && <Text dimColor>  —</Text>}
      {inactive.slice(0, 4).map(a => (
        <Box key={a.id}>
          <Text dimColor>○ {a.name.slice(0, W - 4)}</Text>
        </Box>
      ))}

      <SectionHeader label="Session" />
      <Box>
        <Text color="green">● </Text>
        <Text dimColor>connected</Text>
      </Box>
      <Text dimColor>{host.slice(0, W - 2)}</Text>
      {sessionId && <Text dimColor>{sessionId.slice(0, W - 2)}</Text>}
    </Box>
  );
}
