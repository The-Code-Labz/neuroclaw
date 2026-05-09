import { Box, Text } from 'ink';

export type MessageItem =
  | { kind: 'text';      content: string }
  | { kind: 'tool_call'; tool: string; label: string }
  | { kind: 'tool_done'; tool: string; durationMs?: number };

export type Message = {
  role:       'user' | 'agent';
  agentName?: string;
  items:      MessageItem[];
};

interface Props {
  message: Message;
}

export default function MessageBubble({ message }: Props) {
  const nameColor = message.role === 'user' ? 'blueBright' : 'cyanBright';
  const name      = message.role === 'user' ? 'You' : (message.agentName ?? 'Agent');

  const textContent = message.items
    .filter((i): i is { kind: 'text'; content: string } => i.kind === 'text')
    .map(i => i.content)
    .join('');

  const textLines = textContent.split('\n');

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box>
        <Text dimColor>┌ </Text>
        <Text color={nameColor} bold>{name}</Text>
      </Box>

      {textLines.map((line, i) => (
        <Box key={`text-${i}`}>
          <Text dimColor>│ </Text>
          <Text>{line}</Text>
        </Box>
      ))}

      {message.items
        .filter(i => i.kind === 'tool_call' || i.kind === 'tool_done')
        .map((item, i) => {
          if (item.kind === 'tool_call') {
            return (
              <Box key={`tool-${i}`}>
                <Text dimColor>│ </Text>
                <Text color="yellow">◆ </Text>
                <Text bold>{item.tool}</Text>
                <Text dimColor>  {item.label}</Text>
              </Box>
            );
          }
          if (item.kind === 'tool_done') {
            const dur = item.durationMs != null ? ` (${(item.durationMs / 1000).toFixed(1)}s)` : '';
            return (
              <Box key={`done-${i}`}>
                <Text dimColor>│ </Text>
                <Text color="green">✓ </Text>
                <Text dimColor>{item.tool} done{dur}</Text>
              </Box>
            );
          }
          return null;
        })}

      <Box>
        <Text dimColor>└─</Text>
      </Box>
    </Box>
  );
}
