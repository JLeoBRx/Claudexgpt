# Estado do projeto — AI Command Center

> Atualizado ao final de cada fase.

## Resumo

| Fase | Status | Testes | Observações |
|---|---|---|---|
| 1 — Arquitetura e planejamento | ✅ Concluída | Sondas reais de custo zero (Codex sem credencial → 401; OpenAI chave inválida → 401) | Ver docs 01–05 e ADR-0001…0010 |
| 2 — Backend e banco | ⏳ Próxima | — | — |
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

## Pendências abertas

| ID | Pendência | Depende de |
|---|---|---|
| P1 | Credenciais do usuário para testes live (`ANTHROPIC_API_KEY` ou login Claude feito pelo usuário; `OPENAI_API_KEY`; `CODEX_API_KEY` ou `codex login`) | Usuário |
| P2 | Decidir se o modo `claude_login` (assinatura Max) será usado, ciente da política da Anthropic | Usuário |
| P3 | Daemon Docker indisponível nesta sessão | Ambiente |
