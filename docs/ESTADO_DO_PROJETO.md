# Estado do projeto — AI Command Center

> Atualizado ao final de cada fase.

## Resumo

| Fase | Status | Testes | Observações |
|---|---|---|---|
| 1 — Arquitetura e planejamento | ✅ Concluída | Sondas reais de custo zero (Codex sem credencial → 401; OpenAI chave inválida → 401) | Ver docs 01–05 e ADR-0001…0010 |
| 2 — Backend e banco | ✅ Concluída | 43/43 (unitários + integração com PostgreSQL real) | Fila persistente, API, auth, migrações |
| 3 — Claude Code | ✅ Concluída | Contrato com stream real capturado + fiação do SDK com `query` injetada | Live pendente de credencial (P1) |
| 4 — OpenAI | ✅ Concluída | Contrato (fetch injetado) + **real custo zero** (401 da API real) | Live com geração pendente de credencial (P1) |
| 5 — Codex | ✅ Concluída | Contrato (JSONL real) + Codex SDK real com binário falso + **real custo zero** (binário oficial sem login) | Live com geração pendente de credencial (P1) |
| 6 — Comunicação | ✅ Concluída | Cenários com motor/worker/PostgreSQL reais + provedor simulado | Ver seção Fases 6–9 |
| 7 — Memória | ✅ Concluída | Cenários com motor/worker/PostgreSQL reais + provedor simulado | Ver seção Fases 6–9 |
| 8 — Fallback | ✅ Concluída | Cenários com motor/worker/PostgreSQL reais + provedor simulado | Ver seção Fases 6–9 |
| 9 — Pesquisa | ✅ Concluída | Cenários com motor/worker/PostgreSQL reais + provedor simulado | Ver seção Fases 6–9 |
| 10 — Interface | ✅ Concluída | Typecheck + build + verificação visual (Playwright, claro/escuro) no modo demonstração | `aicc demo` (SIMULADO) |
| 11 — Segurança e testes | ⏳ | — | — |
| 12 — Documentação e implantação | ⏳ | — | — |

## Fase 1 — o que foi feito

- Análise do ambiente (`01-analise-ambiente.md`).
- Pesquisa da documentação oficial de Claude Code / Agent SDK, OpenAI Responses API e Codex CLI/SDK, com inspeção dos tipos dos SDKs oficiais instalados (`02-pesquisa-integracoes.md`).
- Arquitetura (`03-arquitetura.md`), riscos (`04-riscos.md`), plano (`05-plano-implementacao.md`).
- Decisões: ADR-0001 a ADR-0010.

## Fase 2 — o que foi feito

- Monorepo npm workspaces (`server/`, `web/`); TypeScript estrito (ESM, NodeNext).
- Configuração validada com zod; segredos só no ambiente; produção rejeita configurações inseguras.
- Logger `pino` com redação em duas camadas (`Redactor`: valores exatos + padrões de credenciais).
- Esquema PostgreSQL completo (`migrations/001_init.sql`): provedores, agentes, projetos, memória, conversas, mensagens, tarefas (fila), tentativas, eventos, checkpoints, handoffs, decisões de roteamento, pesquisas, artefatos, aprovações, auditoria append-only (trigger), erros/limites/uso de provedores, configurações e sessões.
- Executor de migrações com advisory lock.
- Repositórios com SQL explícito e allowlist de colunas.
- Fila: `claimNext` com `FOR UPDATE SKIP LOCKED`, leases com heartbeat, detecção de leases expirados.
- Worker com N slots, despertar por evento, cancelamento/transferência via barramento, manutenção periódica e desligamento gracioso.
- Barramento de eventos in-process + `LISTEN/NOTIFY` entre processos.
- API Fastify: login/sessões/CSRF, tarefas (criar, listar, detalhar, cancelar, re-tentar, transferir), projetos, agentes, provedores (sem segredos), configurações, auditoria, WebSocket `/ws`.
- `PathGuard` e `CommandGuard` (base da Fase 11) e `WorkspaceService` (manifestos com hash, artefatos).
- CLI `aicc` (`api`, `worker`, `all`, `migrate`, `seed`, `doctor`, `hash-password`).
- Testes: banco isolado por arquivo de teste (clone de template migrado).

**Decisões:** ADR-0011 (autenticação do painel).

**Pendência temporária:** `src/runtime.ts` (ligação do motor do orquestrador ao worker) é concluído na Fase 8; até lá `aicc worker` informa que o motor não está disponível.

## Fases 3–5 — o que foi feito

- **Interface padronizada** `ProviderAdapter` (`run`, `checkHealth`, `capabilities`) e `ProviderRegistry`; eventos normalizados (`session`, `text`, `tool_use`, `command`, `file_change`, `todo`, `web_search`, `rate_limit`, `retry`, `policy_denied`, `error`).
- **Protocolo comum** `AgentTurnOutput` (JSON Schema estrito aceito pelos três provedores + parser tolerante).
- **Classificador central** (`providers/errors.ts`): evidência estruturada → HTTP → erro de sistema → texto; dicas de reset ("resets 3:45pm", "try again in 2h 10m", ISO, cabeçalhos `1s`/`6m0s`).
- **Claude Code** (`providers/claude-code`): Agent SDK oficial; *streaming input* mantido aberto para hooks/MCP; hook `PreToolUse` aplica a política em toda chamada; `settingSources: []`; `permissionMode: 'default'`; ferramentas de rede desabilitadas sem permissão; HOME isolado; chave repassada só no modo `api_key`; `rate_limit_event`/`assistant.error`/`api_error_status` → categorias; `error_max_turns` = progresso parcial; `error_max_budget_usd` = nosso limite; health check sem custo (`claude auth status --json` no modo login).
- **OpenAI** (`providers/openai`): Responses API, Structured Outputs estrito, *function tools* sob a política, `web_search` com **fontes verificadas** (`url_citation` + `action.sources`) separadas das fontes alegadas pelo modelo, cabeçalhos `x-ratelimit-*`, `maxRetries: 0`, health check gratuito (`GET /v1/models`).
- **Codex** (`providers/codex`): Codex SDK oficial; `env` mínimo explícito; `CODEX_HOME` dedicado; `read-only` para revisão e `workspace-write` sem rede para implementação; `approval_policy="never"`; `shell_environment_policy.inherit=core`; **aborto antecipado** em erros fatais (auth/limite de uso/cota); health check `codex login status`.
- **Simulado** (`providers/simulated`): roteiros determinísticos; falhas expressas nos formatos reais e processadas pelos parsers reais.

## Fases 6–9 — o que foi feito

- **Motor** (`orchestrator/engine.ts`): roteia, monta contexto, executa com streaming, persiste eventos (redigidos), checkpoints automáticos (progresso, fim de turno, interrupção, handoff, conclusão, desligamento, recuperação), registra artefatos por diff de manifesto, custos, e decide retry/fallback/pausa/falha.
- **Comunicação** (`messaging/`, `orchestrator/actions.ts`): mensagens persistidas; `expects_reply` cria tarefa de resposta; remetente aguarda e é retomado com a resposta; delegações com dependências (`depends_on`); limites (mensagens por conversa, idas-e-voltas por par, profundidade, subtarefas, tarefas por raiz, iterações, orçamento, repetição).
- **Memória** (`memory/`): snapshot do projeto (objetivos, arquitetura, tecnologias, decisões, problemas, próximas etapas) no contexto de todo agente; busca unificada (memória, pesquisas, mensagens).
- **Fallback** (`orchestrator/fallback.ts`, `health.ts`, `coordinator.ts`): decisão pura por categoria; janelas de reset; circuit breaker; handoff com pacote de contexto; recuperação de leases expirados e desligamento gracioso; retorno do coordenador preferido com mensagem de handback.
- **Pesquisa** (`research/`): cache com similaridade (igualdade normalizada, trigram, full-text), validade (TTL), confiabilidade estimada com justificativa, fontes verificadas × alegadas, deduplicação, quarentena de conteúdo com prompt injection, camada de busca independente de modelo (`SearchProvider`, Brave Search opcional).
- **Segurança aplicada** (`security/policy-engine.ts`): ponto único de decisão para ferramentas do Claude, *function tools* do ChatGPT e ações do simulado; aprovações de uso único vinculadas à ação exata; SSRF bloqueado; ferramentas desconhecidas negadas.
- **Ferramentas de coordenação** em execução: `search_memory`, `lookup_research`, `record_finding`, `get_task_context`, `list_shared_files` (+ `list_files`, `read_file`, `write_file` para o ChatGPT; `search_web` se houver provedor de busca).
- **API**: conversas (e mensagens do usuário para agentes), memória, pesquisas, aprovações, monitor de provedores (erros, limites, uso), dashboard, arquivos do workspace, checkpoints, handoffs, preços.

**Decisões:** ADR-0012. **Correções encontradas pelos testes:** limite de tentativas contava continuações; cadeia de fallback ignorada pelo roteador; retry voltava antes do cooldown; `node script` permitido em tarefa somente leitura.

## Fase 10 — o que foi feito

- Painel React (Vite, TanStack Query, React Router, lucide): **Dashboard** (estado de cada agente, agente trabalhando, KPIs, execuções, atividade ao vivo, histórico, transferências), **Tarefas** (criar com tipo/projeto/agente/prioridade/critérios/orçamento/decomposição/revisão; filtros; detalhe com linha do tempo, tentativas, roteamento explicado, checkpoints, transferências, subtarefas, mensagens; cancelar/re-tentar/transferir), **Conversas** (threads com identidade por agente e envio de mensagens a agentes), **Provedores** (saúde, autenticação, limites reportados em medidores, consumo diário, erros, verificação sem custo), **Memória** (memória do projeto, busca unificada, pesquisas com fontes e confiabilidade), **Aprovações**, **Configurações** (agentes/permissões/limites, coordenação, cadeias de fallback, preferências por tipo, limites anti-loop, circuit breaker, orçamento, provedores por nome de variável, preços), **Auditoria**.
- Tempo real por WebSocket (invalidação de cache por tipo de evento).
- Paleta validada com o validador da skill de visualização (3 cores de agente passam *all-pairs* em claro e escuro); status sempre com ícone + rótulo; tema claro/escuro.
- **Modo demonstração** (`aicc demo`): agentes ligados a provedores SIMULADOS rotulados, reproduzindo diálogo, limite de uso → transferência, revisão e aprovação. Recusado em produção.

**Bugs encontrados pela verificação visual e corrigidos:** efeito React retornando valor (tela em branco nas conversas); arquivos estáticos novos não servidos (`wildcard`); resposta idêntica a pergunta diferente descartada como repetida (agora considera `in_reply_to`, com teste de regressão).

## Pendências abertas

| ID | Pendência | Depende de |
|---|---|---|
| P1 | Credenciais do usuário para testes live (`ANTHROPIC_API_KEY` ou login Claude feito pelo usuário; `OPENAI_API_KEY`; `CODEX_API_KEY` ou `codex login`) | Usuário |
| P2 | Decidir se o modo `claude_login` (assinatura Max) será usado, ciente da política da Anthropic | Usuário |
| P3 | Daemon Docker indisponível nesta sessão | Ambiente |
