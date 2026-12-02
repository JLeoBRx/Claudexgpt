# Estado do projeto — AI Command Center

> Atualizado ao final de cada fase.

## Resumo

| Fase | Status | Testes | Observações |
|---|---|---|---|
| 1 — Arquitetura e planejamento | ✅ Concluída | Sondas reais de custo zero (Codex sem credencial → 401; OpenAI chave inválida → 401) | Ver docs 01–05 e ADR-0001…0010 |
| 2 — Backend e banco | ✅ Concluída | 43/43 (unitários + integração com PostgreSQL real) | Fila persistente, API, auth, migrações |
| 3 — Claude Code | ⏳ | — | — |
| 4 — OpenAI | ⏳ | — | — |
| 5 — Codex | ⏳ | — | — |
| 6 — Comunicação | ⏳ | — | — |
| 7 — Memória | ⏳ | — | — |
| 8 — Fallback | ⏳ | — | — |
| 9 — Pesquisa | ⏳ | — | — |
| 10 — Interface | ⏳ | — | — |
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

## Pendências abertas

| ID | Pendência | Depende de |
|---|---|---|
| P1 | Credenciais do usuário para testes live (`ANTHROPIC_API_KEY` ou login Claude feito pelo usuário; `OPENAI_API_KEY`; `CODEX_API_KEY` ou `codex login`) | Usuário |
| P2 | Decidir se o modo `claude_login` (assinatura Max) será usado, ciente da política da Anthropic | Usuário |
| P3 | Daemon Docker indisponível nesta sessão | Ambiente |
