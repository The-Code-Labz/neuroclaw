// In-code tool registration for the @openai/agents backbone. Reuses the exact
// tool selection + JSON-schema generation the legacy OpenAI loop uses
// (buildOpenAiTools) and routes execution back through dispatchOpenAiTool, so
// tool behavior + gating are identical — just driven by the SDK.
import { tool } from '@openai/agents';
import { config } from '../config';
import { buildOpenAiTools, dispatchOpenAiTool } from '../tools/adapters/openai';
import type { ToolContext } from '../tools/context';

/** True when this provider key is routed to the Agents-SDK backbone. */
export function backboneEnabled(key: string): boolean {
  return config.openaiAgents.providers.includes(key);
}

/** Map the registry's core+meta tools onto @openai/agents `tool()` defs. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function buildAgentsSdkTools(ctx: ToolContext): any[] {
  return buildOpenAiTools(ctx).map((t) =>
    tool({
      name:        t.function.name,
      description: t.function.description ?? '',
      // buildOpenAiTools already emits stripped JSON Schema via z.toJSONSchema.
      // Our tools are open-ended (optional fields, additionalProperties:true,
      // z.any() args), so strict mode is disabled.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      parameters:  t.function.parameters as any,
      strict:      false,
      // JSON-schema params ⇒ execute receives a parsed object; dispatchOpenAiTool
      // takes a JSON string, so stringify before forwarding.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      execute: (args: unknown) => dispatchOpenAiTool(t.function.name, JSON.stringify(args ?? {}), ctx),
    }),
  );
}
