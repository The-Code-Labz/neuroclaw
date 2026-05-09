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

function countLines(msg: Message): number {
  let n = 2; // ┌ header + └─ footer
  for (const item of msg.items) {
    if (item.kind === 'text') {
      n += Math.max(1, item.content.split('\n').length);
    } else {
      n += 1; // tool_call or tool_done is one line
    }
  }
  return n + 1; // +1 for marginBottom={1}
}

export default function ConversationPane({
  messages, scrollOffset, pendingAgentPick, agents, cwd, agentName,
}: Props) {
  const { stdout } = useStdout();
  // 2 header rows + 3 input bar rows (border + content + possible error line)
  const available = Math.max(4, (stdout?.rows ?? 24) - 5);

  const end = Math.max(0, messages.length - scrollOffset);
  let start = end;
  let used  = 0;
  while (start > 0) {
    const h = countLines(messages[start - 1]!);
    if (used + h > available) break;
    used += h;
    start--;
  }
  const visible = messages.slice(start, end || undefined);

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
          <Text dimColor>{scrollOffset} newer msg below — ↓ to scroll down</Text>
        </Box>
      )}
    </Box>
  );
}
