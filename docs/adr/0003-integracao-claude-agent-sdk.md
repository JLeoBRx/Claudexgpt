# ADR-0003 — Claude via Agent SDK oficial, com dois modos de autenticação

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Contexto
Opções oficiais: `claude -p` (headless) ou `@anthropic-ai/claude-agent-sdk` (que executa o binário oficial do Claude Code). A política da Anthropic (legal-and-compliance) diz que produtos, "including those using the Agent SDK, should use API key authentication", que desenvolvedores não podem "collect, store, or intermediate Claude.ai credentials or session tokens", mas não impede "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription".

## Decisão
1. Adaptador `claude_code` usa o **Agent SDK** (mensagens tipadas, `hooks.PreToolUse` em processo para aplicar nossa política em toda chamada de ferramenta, `abortController`, `maxBudgetUsd`, `outputFormat`, `resume`, MCP em processo).
2. `CLAUDE_AUTH_MODE=api_key` (padrão recomendado): repassa somente `ANTHROPIC_API_KEY` ao processo filho.
3. `CLAUDE_AUTH_MODE=claude_login` (opcional): **nenhuma** credencial é repassada; o binário usa o login que o próprio usuário fez pelo fluxo da Anthropic (`claude auth login`) no host/contêiner do worker. O sistema nunca lê nem armazena tokens. A UI exibe aviso de uso "ordinary, individual".
4. `settingSources: []` para isolar a execução das configurações pessoais do usuário; `permissionMode: 'default'`; nunca `bypassPermissions`.
5. Detecção de limite pelos sinais estruturados `rate_limit_event`, `assistant.error`, `result.is_error/api_error_status`; texto apenas como último recurso.

## Consequências
+ Sinais de limite precisos com horário de reset (assinatura).
+ Política aplicada mesmo a ferramentas auto-aprovadas (hooks rodam primeiro).
− Dependência do binário nativo do SDK (pacotes opcionais por plataforma) — imagem Docker precisa da plataforma correta.
