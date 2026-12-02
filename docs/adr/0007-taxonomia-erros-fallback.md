# ADR-0007 — Taxonomia de erros e política de fallback

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Decisão
Categorias: `rate_limit`, `usage_limit`, `quota_exhausted`, `overloaded`, `server_error`, `network`, `auth`, `invalid_request`, `timeout`, `budget_exceeded`, `policy_denied`, `task_failure`, `cancelled`, `unknown`. Cada uma define: re-tentar no mesmo provedor?, fallback?, novo estado do provedor, necessidade de alerta humano (tabela em `03-arquitetura.md` §5).

Ordem de evidência do classificador: (1) campos estruturados do provedor (`rate_limit_event`, `assistant.error`, HTTP `status` + `error.code/type`), (2) cabeçalhos (`retry-after`, `x-ratelimit-*`), (3) códigos de erro de sistema (`ECONNRESET`, `ETIMEDOUT`…), (4) padrões de texto conservadores. Erros da **tarefa** (agente concluiu mas falhou) nunca penalizam a saúde do provedor nem disparam fallback por indisponibilidade.

Retry com backoff exponencial e *full jitter*, respeitando `Retry-After`/`resetsAt` como mínimo; espera inline máxima configurável; circuit breaker por provedor.

## Consequências
+ Evita re-tentar erros que só um humano resolve (auth, cota) e evita abandonar provedores por falhas transitórias.
