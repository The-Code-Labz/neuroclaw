import { Box, Text, useStdout } from 'ink';
import MessageBubble, { Message } from './MessageBubble';
import type { RemoteAgent } from '../remote';

interface Props {
  messages:         Message[];
  scrollOffset:     number;
  pendingAgentPick: boolean;
  agents:           RemoteAgent[];
  cwd:              string;
  agentName:        string;
}

export default function ConversationPane({
  messages, scrollOffset, pendingAgentPick, agents, cwd, agentName,
}: Props) {
  const { stdout } = useStdout();
  const availableRows = ((stdout?.rows) ?? 24) - 5;
  const maxVisible    = Math.max(1, Math.floor(availableRows / 3));

  const end     = Math.max(0, messages.length - scrollOffset);
  const start   = Math.max(0, end - maxVisible);
  const visible = messages.slice(start, end);

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1}>
      <Box marginBottom={1}>
        <Text color="cyanBright" bold>nclaw  </Text>
        <Text dimColor>code agent  ·  {cwd}  ·  </Text>
        <Text color="cyanBright">{agentName}</Text>
      </Box>

      {pendingAgentPick && (
        <Box flexDirection="column" marginBottom={1}>
          {agents.map((a, i) => (
            <Box key={a.id}>
              <Text dimColor>{i + 1}. </Text>
              <Text bold color="cyanBright">{a.name}</Text>
              <Text dimColor>  {a.role}</Text>
            </Box>
          ))}
        </Box>
      )}

      {!pendingAgentPick && visible.map((msg, i) => (
        <MessageBubble key={start + i} message={msg} />
      ))}

      {scrollOffset > 0 && (
        <Box>
          <Text dimColor>↑ {scrollOffset} more below · ↓ to scroll down</Text>
        </Box>
      )}
    </Box>
  );
}
