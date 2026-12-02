# 02 — Pesquisa das integrações oficiais

> Fase 1 · Consultado em 2026-12-02. Fontes oficiais citadas em cada seção.
> Complementado pela inspeção das definições de tipos dos SDKs oficiais (fonte de verdade da versão instalada) e por sondas reais de custo zero.

---

## 1. Claude Code (Agente 1 — Claude)

### 1.1 Formas oficiais de execução programática

| Forma | Como | Fonte |
|---|---|---|
| CLI headless | `claude -p "<prompt>" --output-format json\|stream-json` | https://code.claude.com/docs/en/headless |
| Agent SDK (TypeScript) | `npm install @anthropic-ai/claude-agent-sdk` → `query({ prompt, options })` (async generator de mensagens) | https://code.claude.com/docs/en/agent-sdk/overview |
| Retomada de sessão | CLI: `--resume <session_id>` / SDK: `options.resume` | headless / SDK |

O SDK executa **o binário oficial do Claude Code** (pacote opcional por plataforma, ex.: `@anthropic-ai/claude-agent-sdk-linux-x64`) e conversa com ele por stdin/stdout. A opção `pathToClaudeCodeExecutable` permite usar o `claude` instalado pelo usuário.

Opções relevantes do SDK (verificadas em `sdk.d.ts` v0.3.334): `cwd`, `env`, `model`, `fallbackModel`, `maxTurns`, `maxBudgetUsd`, `permissionMode`, `allowedTools`, `disallowedTools`, `canUseTool`, `hooks` (inclui `PreToolUse` em processo), `mcpServers`, `outputFormat` (JSON Schema), `resume`, `abortController`, `settingSources` (`[]` = não carregar configurações do usuário), `systemPrompt`, `sandbox`.

### 1.2 Autenticação e política de uso (ponto crítico)

Ordem de precedência (https://code.claude.com/docs/en/authentication): credenciais de nuvem (Bedrock/Vertex/Foundry) → `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → `apiKeyHelper` → `CLAUDE_CODE_OAUTH_TOKEN` (gerado por `claude setup-token`, requer assinatura) → login de assinatura via `/login`.

Política (https://code.claude.com/docs/en/legal-and-compliance, seção "Authentication and credential use"), trechos literais:

> "OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."

> "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow."

> "[...] Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription [...]"

> "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."

**Consequências de projeto (ADR-0003):**
- Modo padrão recomendado para automação: **`api_key`** (`ANTHROPIC_API_KEY` da Claude Console, faturamento de API).
- Modo opcional **`claude_login`** (assinatura Max do próprio usuário): o usuário faz login **diretamente no binário oficial** (`claude /login` ou `claude auth login`) na máquina/contêiner do worker. O AI Command Center **nunca coleta, armazena, lê ou repassa** tokens claude.ai — apenas executa o binário, que usa o login feito pelo fluxo da Anthropic. A interface exibe um aviso de que o uso deve permanecer "ordinary, individual usage" e que a conformidade com os termos é responsabilidade do titular.
- O sistema **não** tenta contornar limites (sem rodízio de contas, sem compartilhamento de sessão).

### 1.3 Sinais de erro e de limite (estruturados)

Verificado nos tipos do SDK e confirmado em saída real `stream-json`:

| Sinal | Formato | Uso no classificador |
|---|---|---|
| `rate_limit_event` | `rate_limit_info: { status: 'allowed'\|'allowed_warning'\|'rejected', resetsAt (epoch s), rateLimitType: 'five_hour'\|'seven_day'\|'seven_day_opus'\|..., utilization }` (+ `unifiedWindows` na saída real) | Limite de assinatura com horário exato de reset; `allowed_warning` permite preparar handoff |
| `assistant.error` | `'authentication_failed' \| 'oauth_org_not_allowed' \| 'account_on_hold' \| 'verification_required' \| 'billing_error' \| 'rate_limit' \| 'overloaded' \| 'invalid_request' \| 'model_not_found' \| 'server_error' \| 'max_output_tokens' \| 'cloud_credential_error' \| 'unknown'` | Categoria do erro |
| `system/api_retry` | `attempt, max_retries, retry_delay_ms, error_status, error` | O próprio CLI re-tenta; registramos as tentativas |
| `result` | `subtype: 'success' \| 'error_during_execution' \| 'error_max_turns' \| 'error_max_budget_usd' \| 'error_max_structured_output_retries'`, `is_error`, `api_error_status`, `total_cost_usd`, `usage`, `modelUsage`, `permission_denials`, `session_id`, `structured_output` | Resultado, custo (estimativa), sessão retomável |

Mensagens textuais documentadas (https://code.claude.com/docs/en/errors, extraídas por resumo — tratadas como padrão secundário): "You've hit your session limit · resets 3:45pm", "You've hit your weekly limit · resets …", "API Error: Server is temporarily limiting requests (not your usage limit)", "API Error: Request rejected (429)", "Login expired".

Exemplo real capturado (sonda de 2026-12-02):
```json
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796237400,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.06,"resetsAt":1796237400,"status":"allowed"},"seven_day":{"utilization":0.43,"resetsAt":1796598000,"status":"allowed"}}}}
```

### 1.4 Permissões

Ordem de avaliação (https://code.claude.com/docs/en/agent-sdk/permissions): Hooks → regras deny → regras ask → modo de permissão → regras allow → `canUseTool`. "Auto-approved tools never reach `canUseTool`." Por isso a política do sistema é aplicada no **hook `PreToolUse`** (executado para toda chamada de ferramenta), com `disallowedTools` como segunda barreira e `permissionMode: 'default'` + `canUseTool` como terceira. Modos: `default`, `acceptEdits`, `bypassPermissions`, `plan`, `dontAsk`, `auto`. O sistema **nunca** usa `bypassPermissions`.

---

## 2. OpenAI API (Agente 2 — ChatGPT)

### 2.1 Faturamento separado (confirmado)

https://help.openai.com/en/articles/8156019:
> "ChatGPT and the API platform have separate billing systems." — "API usage is billed separately from your ChatGPT subscription."

O agente ChatGPT do sistema usa **exclusivamente a API** (`OPENAI_API_KEY` da plataforma). A assinatura ChatGPT não fornece créditos de API.

### 2.2 Responses API

`POST /v1/responses` via SDK oficial `openai` (Node). Parâmetros usados: `model`, `instructions`, `input`, `tools`, `text.format` (`json_schema` = Structured Outputs), `max_output_tokens`, `reasoning.effort`, `previous_response_id`, `store`, `include`. Resposta: `id`, `status`, `output[]`, `output_text`, `usage { input_tokens, output_tokens, total_tokens }`, `error`, `incomplete_details`.
Fonte: https://developers.openai.com/api/reference/resources/responses/methods/create

Modelos atuais (https://developers.openai.com/api/docs/models): `gpt-6.2-astra` (flagship, raciocínio complexo e código), `gpt-6.2-sol` (uso cotidiano, agentes em escala), `gpt-6.1-terra`, `gpt-6-luna`. Padrão do sistema: `gpt-6.2-sol` (configurável por agente).

### 2.3 Pesquisa na web com citações

https://developers.openai.com/api/docs/guides/tools-web-search: ferramenta `{ "type": "web_search" }` (a antiga `web_search_preview` é legado). Citações chegam como anotações `url_citation` (`url`, `title`, `start_index`, `end_index`) no item `message`; a lista completa de fontes consultadas vem com `include: ["web_search_call.action.sources"]`. Opções: `search_context_size`, `user_location`, `filters.allowed_domains`.

### 2.4 Limites e erros

Cabeçalhos (https://developers.openai.com/api/docs/guides/rate-limits): `retry-after`, `x-ratelimit-limit-requests`, `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-requests` (ex.: `1s`), `x-ratelimit-reset-tokens` (ex.: `6m0s`).

Classificação (https://developers.openai.com/api/docs/guides/error-codes):

| HTTP | Código/tipo | Categoria no sistema | Re-tentar? |
|---|---|---|---|
| 429 | "Rate limit reached…", `slow_down` | `rate_limit` | Sim, após `Retry-After` + jitter |
| 429 | `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `organization_usage_limit_exceeded`, `billing_hard_limit_reached` | `quota_exhausted` | **Não** ("Retrying billing, spend, or quota errors won't restore API access") |
| 401 | `invalid_api_key`, "Incorrect API key provided" | `auth` | Não |
| 403 | região/permissão | `auth` | Não |
| 400 | `invalid_request_error`, `context_length_exceeded` | `invalid_request` | Não (mesma configuração) |
| 500 | server error | `server_error` | Sim, com backoff |
| 503 | `server_is_overloaded` | `overloaded` | Sim, após `Retry-After` |

Recomendação oficial: ao implementar retry próprio, desativar o do SDK (`maxRetries: 0`), respeitar `Retry-After` como mínimo, backoff exponencial com jitter e limite de tentativas e de tempo total.

---

## 3. Codex (Agente 3 — ChatGPT Code)

> As páginas `developers.openai.com/codex/*` redirecionam (308) para `learn.chatgpt.com/docs/*`.

### 3.1 Execução não interativa

https://learn.chatgpt.com/docs/non-interactive-mode: `codex exec "<prompt>"`; com `--json` o stdout vira JSONL com eventos `thread.started`, `turn.started`, `turn.completed` (com `usage`), `turn.failed`, `item.*`, `error`. Também: `--output-schema` (resposta final conforme JSON Schema), `-o/--output-last-message`, `--sandbox read-only|workspace-write|danger-full-access` (padrão **read-only**), `--skip-git-repo-check`, `--ephemeral`, `codex exec resume <SESSION_ID>`.

### 3.2 Codex SDK (TypeScript)

https://learn.chatgpt.com/docs/codex-sdk: "The TypeScript SDK wraps the `codex` CLI from `@openai/codex`. It spawns the CLI and exchanges JSONL events over stdin/stdout." API: `new Codex(opts).startThread(threadOpts)` / `resumeThread(id)`; `thread.run(input, { outputSchema, signal })`; `thread.runStreamed()`.
Tipos verificados (`index.d.ts` v0.173.0): `ThreadOptions { model, sandboxMode, workingDirectory, skipGitRepoCheck, modelReasoningEffort, networkAccessEnabled, webSearchMode, approvalPolicy, additionalDirectories }`; `CodexOptions { codexPathOverride, baseUrl, apiKey, config, env }`. Se `env` for passado, **substitui** todo o ambiente herdado (útil para isolamento). Itens: `agent_message`, `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `todo_list`, `error`. `Usage { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens }`.

### 3.3 Autenticação e limites

https://learn.chatgpt.com/docs/auth: login ChatGPT (acesso por assinatura) **ou** chave de API (cobrança por uso). "You can use `CODEX_API_KEY` with `codex exec` [...] the TypeScript SDK". "API keys are still the recommended default for automation." Credenciais do login ficam em `CODEX_HOME/auth.json` — "Treat `~/.codex/auth.json` like a password".
https://learn.chatgpt.com/docs/pricing: "API-key sessions use separate API pricing, not your ChatGPT allowance." Planos têm janelas de 5 horas (Plus/Business) e limites semanais; **não há API documentada para consultar uso restante** em `exec`/SDK — o monitor exibirá "não reportado pelo provedor".

Erros do Codex chegam **somente como texto** (`turn.failed.error.message`, evento `error`) → classificação por padrões (status HTTP embutido, "usage limit", "rate limit", "Unauthorized"...).

### 3.4 Sandbox e aprovações

https://learn.chatgpt.com/codex/agent-approvals-security: `read-only`, `workspace-write` (rede desligada por padrão; `.git`, `.codex`, `.agents` protegidos), `danger-full-access` ("not recommended"). Política de aprovação para execução não interativa: `never`. O sistema usa `read-only` para revisão de código e `workspace-write` (sem rede) para implementação; **nunca** `danger-full-access`.

---

## 4. Diferenças de autenticação e limites (resumo)

| Agente | Autenticação recomendada | Alternativa | Limites | Como o limite é reportado |
|---|---|---|---|---|
| Claude | `ANTHROPIC_API_KEY` | Login de assinatura feito pelo usuário no binário oficial | API: rate limits por organização; Assinatura: janelas 5h/semanais | `rate_limit_event` estruturado (com `resetsAt`), `assistant.error`, `result.is_error` |
| ChatGPT | `OPENAI_API_KEY` (plataforma) | — (assinatura ChatGPT **não** serve) | RPM/TPM por tier + créditos | HTTP 429/401/5xx + cabeçalhos `x-ratelimit-*` |
| Codex | `CODEX_API_KEY` | Login ChatGPT do usuário (`codex login`) | API: tiers; Plano: janelas 5h/semanais | Apenas texto no evento `turn.failed`/`error` |

Codex CLI e OpenAI API **não** compartilham autenticação nem limites obrigatoriamente: o Codex pode estar logado via ChatGPT enquanto a API usa outra chave/organização. O sistema trata cada agente como provedor independente, com saúde, limites e custos próprios.

---

## 5. Sondas reais executadas (custo zero) — formatos que alimentam o classificador

| Sonda | Resultado real |
|---|---|
| Codex `exec --json` sem credencial (`CODEX_HOME` isolado) | ~10 eventos `error` "Reconnecting… n/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header …)", fallback WebSocket→HTTPS, depois `turn.failed` com a mesma mensagem; exit code 1; ~20 s |
| `codex login status` sem credencial | "Not logged in" (exit 0) |
| OpenAI `responses.create` com chave inválida | `AuthenticationError`, `status: 401`, `code: "invalid_api_key"`, `type: "invalid_request_error"` |
| Claude `-p --output-format stream-json` | Ver §1.3 (autenticado pelo ambiente hospedeiro; não reutilizado) |

Implicação: o Codex consome ~20 s re-tentando um erro de autenticação; o adaptador deve **abortar cedo** ao detectar `401`/`Unauthorized` no primeiro evento `error`, evitando desperdício.
