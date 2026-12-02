# AI Command Center

Sistema multiagente que coordena **Claude (Claude Code)**, **ChatGPT (OpenAI API)** e **Codex (Codex CLI)** com fila persistente, memória compartilhada, pesquisa centralizada, comunicação entre agentes e **fallback automático** quando um provedor atinge limite de uso ou fica indisponível.

> Status: em desenvolvimento por fases. Veja [`docs/ESTADO_DO_PROJETO.md`](docs/ESTADO_DO_PROJETO.md).

## Documentação

| Documento | Conteúdo |
|---|---|
| [01 — Análise do ambiente](docs/01-analise-ambiente.md) | Ferramentas, rede, credenciais, achados |
| [02 — Pesquisa das integrações](docs/02-pesquisa-integracoes.md) | Documentação oficial, autenticação, limites, formatos reais |
| [03 — Arquitetura](docs/03-arquitetura.md) | Componentes, domínio, fluxos, fallback, segurança |
| [04 — Riscos](docs/04-riscos.md) | Riscos e mitigações |
| [05 — Plano](docs/05-plano-implementacao.md) | Fases e matriz de testes |
| [ADRs](docs/adr/) | Decisões arquiteturais |
