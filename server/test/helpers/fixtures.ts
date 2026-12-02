import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export function loadJsonl(name: string): Record<string, unknown>[] {
  return fs
    .readFileSync(path.join(dir, name), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** A Claude stream where the subscription window is exhausted (real message shapes, status=rejected). */
export function claudeUsageLimitStream(resetsAtEpochSec: number): unknown[] {
  const session = '9b1d2c3e-0000-4000-8000-000000000001';
  return [
    { type: 'system', subtype: 'init', session_id: session, model: 'claude-sonnet-5-5' },
    { type: 'assistant', session_id: session, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Começando a implementação…' }] } },
    { type: 'assistant', session_id: session, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'TodoWrite', input: { todos: [{ content: 'Criar esquema', status: 'completed', activeForm: 'Criando' }, { content: 'Implementar API', status: 'in_progress', activeForm: 'Implementando' }, { content: 'Escrever testes', status: 'pending', activeForm: 'Escrevendo' }] } }] } },
    {
      type: 'rate_limit_event',
      session_id: session,
      rate_limit_info: { status: 'rejected', resetsAt: resetsAtEpochSec, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 1.0, resetsAt: resetsAtEpochSec, status: 'rejected' } } },
    },
    { type: 'assistant', session_id: session, parent_tool_use_id: null, error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 3:45pm" }] } },
    { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, num_turns: 3, result: "You've hit your session limit · resets 3:45pm", session_id: session, total_cost_usd: 0.12, usage: { input_tokens: 1200, output_tokens: 300 }, permission_denials: [] },
  ];
}
