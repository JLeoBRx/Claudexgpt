# ADR-0005 — Codex via Codex SDK oficial

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Decisão
`@openai/codex-sdk` (encapsula `codex exec`), com: `env` mínimo explícito (substitui o ambiente herdado), `CODEX_HOME` dedicado e persistente (fora de `/tmp`), `sandboxMode: 'read-only'` para revisão e `'workspace-write'` com `networkAccessEnabled: false` para implementação, `approvalPolicy: 'never'`, `outputSchema` com o protocolo comum, `AbortSignal` para timeout. Autenticação recomendada: `CODEX_API_KEY`; alternativa: login ChatGPT feito pelo usuário com `codex login` dentro do `CODEX_HOME` do sistema. Health check sem custo: `codex login status`.

## Consequências
+ Mesmo motor do Codex CLI, com sandbox nativa.
− Erros só como texto → classificação por padrões; aborto antecipado em 401 (o CLI re-tenta ~10 vezes).
− Sem API para uso restante de plano → monitor mostra "não reportado".
