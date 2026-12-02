import { z } from 'zod';
import { MESSAGE_KINDS, TASK_TYPES } from './types.js';

/**
 * Common structured output produced by every agent turn (ADR-0006). The JSON Schema is
 * "strict-compatible" (all properties required, additionalProperties false, optional values as
 * null) so it is accepted by OpenAI Structured Outputs, Claude `outputFormat` and Codex `outputSchema`.
 */

export const AGENT_MESSAGE_KINDS = ['message', 'request_analysis', 'question', 'challenge', 'second_opinion', 'review_request', 'error_report', 'answer', 'conclusion'] as const;

const str = { type: 'string' } as const;
const strArr = { type: 'array', items: { type: 'string' } } as const;
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });
const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

export const AGENT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = obj({
  status: { type: 'string', enum: ['completed', 'in_progress', 'needs_input', 'blocked', 'failed'], description: 'completed = task done; in_progress = partial progress, continue later; needs_input = waiting for replies to your messages/delegations; blocked = needs a human; failed = cannot be done' },
  summary: { ...str, description: 'Short summary of what you did in this turn' },
  result: { ...str, description: 'Main deliverable (markdown). Empty string if none yet' },
  completed_steps: strArr,
  remaining_steps: strArr,
  files_changed: { ...strArr, description: 'Workspace-relative paths you created/modified' },
  messages: {
    type: 'array',
    description: 'Messages to other agents (claude, chatgpt, codex)',
    items: obj({
      to: str,
      kind: { type: 'string', enum: [...AGENT_MESSAGE_KINDS] },
      content: str,
      expects_reply: { type: 'boolean' },
    }),
  },
  delegations: {
    type: 'array',
    description: 'Subtasks to delegate. depends_on holds indexes of other delegations in this array',
    items: obj({
      to: { ...str, description: 'agent id or "auto"' },
      task_type: { type: 'string', enum: [...TASK_TYPES] },
      title: str,
      description: str,
      acceptance_criteria: strArr,
      depends_on: { type: 'array', items: { type: 'integer' } },
      wait_for_result: { type: 'boolean' },
    }),
  },
  findings: {
    type: 'array',
    description: 'Research findings to store in shared memory (always with sources when external)',
    items: obj({
      question: str,
      answer: str,
      summary: str,
      sources: { type: 'array', items: obj({ url: str, title: str }) },
      confidence: { type: 'number' },
    }),
  },
  decisions: { type: 'array', items: obj({ title: str, decision: str, rationale: str }) },
  issues: { type: 'array', items: obj({ title: str, description: str, severity: { type: 'string', enum: ['low', 'medium', 'high'] } }) },
  next_steps: strArr,
  review: nullable(obj({ verdict: { type: 'string', enum: ['approved', 'changes_requested', 'rejected'] }, comments: str })),
});

// ---------------------------------------------------------------------------
// Lenient parser: tolerates missing arrays/fields so a slightly off output is still usable.
// ---------------------------------------------------------------------------
const arr = <T extends z.ZodTypeAny>(t: T) => z.array(t).nullish().transform((v) => v ?? []);
const s = z.string().nullish().transform((v) => v ?? '');

export const AgentTurnOutputSchema = z.object({
  status: z.enum(['completed', 'in_progress', 'needs_input', 'blocked', 'failed']).catch('completed'),
  summary: s,
  result: s,
  completed_steps: arr(z.string()),
  remaining_steps: arr(z.string()),
  files_changed: arr(z.string()),
  messages: arr(
    z.object({
      to: z.string(),
      kind: z.enum([...AGENT_MESSAGE_KINDS]).catch('message'),
      content: z.string(),
      expects_reply: z.boolean().nullish().transform((v) => v ?? false),
    }),
  ),
  delegations: arr(
    z.object({
      to: z.string().nullish().transform((v) => v ?? 'auto'),
      task_type: z.enum(TASK_TYPES).catch('general'),
      title: z.string(),
      description: z.string(),
      acceptance_criteria: arr(z.string()),
      depends_on: arr(z.number().int()),
      wait_for_result: z.boolean().nullish().transform((v) => v ?? true),
    }),
  ),
  findings: arr(
    z.object({
      question: z.string(),
      answer: z.string(),
      summary: s,
      sources: arr(z.object({ url: z.string(), title: s })),
      confidence: z.number().min(0).max(1).nullish().transform((v) => v ?? 0.5),
    }),
  ),
  decisions: arr(z.object({ title: z.string(), decision: z.string(), rationale: s })),
  issues: arr(z.object({ title: z.string(), description: s, severity: z.enum(['low', 'medium', 'high']).catch('medium') })),
  next_steps: arr(z.string()),
  review: z
    .object({ verdict: z.enum(['approved', 'changes_requested', 'rejected']), comments: s })
    .nullish()
    .transform((v) => v ?? null),
});

export type AgentTurnOutput = z.output<typeof AgentTurnOutputSchema>;
export type AgentMessageKind = (typeof AGENT_MESSAGE_KINDS)[number];
void MESSAGE_KINDS;

/** Parses structured output; falls back to extracting the last JSON object from free text. */
export function parseAgentOutput(structured: unknown, fallbackText: string): { output: AgentTurnOutput; valid: boolean } {
  const candidates: unknown[] = [];
  if (structured !== undefined && structured !== null) candidates.push(structured);
  const fromText = extractJsonObject(fallbackText);
  if (fromText !== null) candidates.push(fromText);
  for (const c of candidates) {
    const parsed = AgentTurnOutputSchema.safeParse(c);
    if (parsed.success) return { output: parsed.data, valid: true };
  }
  // Free-text answer: keep it as the deliverable rather than discarding work.
  return {
    output: AgentTurnOutputSchema.parse({
      status: 'completed',
      summary: fallbackText.slice(0, 500),
      result: fallbackText,
    }),
    valid: false,
  };
}

export function extractJsonObject(text: string): unknown | null {
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  let last: string | null = null;
  while ((m = fenced.exec(text)) !== null) last = m[1] ?? null;
  const attempts = [last, text.trim()].filter((x): x is string => !!x);
  for (const a of attempts) {
    try {
      return JSON.parse(a);
    } catch {
      /* try next */
    }
  }
  // Outermost {...} span
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

export const OUTPUT_INSTRUCTIONS = `Ao terminar este turno, responda SOMENTE com um objeto JSON válido conforme o esquema AgentTurnOutput:
- status: "completed" (tarefa concluída), "in_progress" (progresso parcial; continuará depois), "needs_input" (aguardando respostas às suas mensagens/delegações), "blocked" (precisa de um humano) ou "failed".
- summary, result (entregável em markdown), completed_steps, remaining_steps, files_changed.
- messages: mensagens a outros agentes ("claude", "chatgpt", "codex") com kind e expects_reply.
- delegations: subtarefas (to = id do agente ou "auto", task_type, title, description, acceptance_criteria, depends_on, wait_for_result).
- findings: achados de pesquisa SEMPRE com fontes (url, title) quando vierem de fontes externas.
- decisions, issues, next_steps, review (ou null).
Use listas vazias quando não houver itens.`;
