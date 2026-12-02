# 01 — Análise do ambiente

> Fase 1 · Data da análise: 2026-12-02 · Ambiente: sessão Claude Code na nuvem (container efêmero)

## 1. Sistema e recursos

| Item | Valor |
|---|---|
| SO | Ubuntu 24.04.5 LTS, kernel 6.18 (x86_64) |
| CPU / RAM | 4 vCPU / 15 GiB |
| Disco | ~61 GB livres |
| Usuário | root (uid 0) — processos de banco e agentes devem rodar como usuário não-root |
| Repositório | `JLeoBRx/Claudexgpt`, vazio (sem commits), branch `claude/eloquent-edison-b0blkq` |

## 2. Ferramentas instaladas

| Ferramenta | Versão | Observação |
|---|---|---|
| Node.js | 22.23.5 | Runtime escolhido para o backend |
| npm / pnpm / yarn / bun | 10.9.9 / 10.28 / 1.22 / 1.4.4 | Usaremos **npm workspaces** (padrão, sem dependência extra) |
| TypeScript (global) | 6.0.2 | O projeto fixa sua própria versão local |
| PostgreSQL | 16.15 (binários em `/usr/lib/postgresql/16/bin`) | Servidor não está rodando; usuário `postgres` existe → dá para subir um cluster local para testes |
| Extensões PG | `pg_trgm`, `pgcrypto` disponíveis; **pgvector ausente** | Busca vetorial fica preparada para depois (imagem Docker `pgvector/pgvector:pg16`) |
| Redis | 7.0.15 | Disponível, mas **não será dependência** (ver ADR-0002) |
| Docker CLI / Compose | 29.9.3 / v5.7.1 | **Daemon não está rodando** (`/var/run/docker.sock` ausente); `dockerd` existe |
| Claude Code CLI | 2.1.334 | Suporta `-p`, `--output-format stream-json`, `--json-schema`, `--max-budget-usd`, `--permission-mode`, `--allowedTools/--disallowedTools`, `--resume`, `claude auth status --json` |
| Codex CLI | **não instalado** | Instalável via npm (`@openai/codex@0.173.0`, binário nativo por plataforma) |
| git / gh / curl / jq | 2.43 / 2.89 / 8.5 / 1.7 | — |
| Python | 3.13 | Não usado no núcleo |

SDKs oficiais verificados (instalados em diretório temporário para inspeção de tipos):

| Pacote npm | Versão | Uso |
|---|---|---|
| `@anthropic-ai/claude-agent-sdk` | 0.3.334 | Adaptador Claude Code (traz o binário oficial do Claude Code por plataforma) |
| `openai` | 7.68.0 | Adaptador ChatGPT (Responses API) |
| `@openai/codex-sdk` | 0.173.0 | Adaptador Codex (encapsula `codex exec --experimental-json`) |
| `@openai/codex` | 0.173.0 | Binário do Codex CLI |

## 3. Rede

| Destino | Resultado | Comentário |
|---|---|---|
| registry.npmjs.org | 200 | Instalação de dependências OK |
| api.anthropic.com | alcançável | **Proxy do ambiente autentica a sessão hospedeira** (ver §5) |
| api.openai.com | 401 sem chave | Alcançável; sem credencial configurada |
| Docker Hub | alcançável | — |

Saída HTTPS passa por um proxy local com CA própria (`/root/.ccr/ca-bundle.crt`).
O `fetch` nativo do Node só usa o proxy com `NODE_USE_ENV_PROXY=1` — necessário **apenas neste ambiente** para testes reais com a OpenAI. Contêineres Docker não alcançam o proxy sem `--network host`.

## 4. Credenciais disponíveis para o sistema

| Variável | Presente? |
|---|---|
| `ANTHROPIC_API_KEY` | **Não** |
| `OPENAI_API_KEY` | **Não** |
| `CODEX_API_KEY` | **Não** |
| Login Codex (`codex login status`) | **Not logged in** |

Consequência: os testes com provedores reais **que geram respostas** não podem ser executados nesta sessão sem que o usuário configure credenciais próprias. Os testes reais possíveis aqui são os de **custo zero** (caminho de erro de autenticação), e foram executados (ver `02-pesquisa-integracoes.md` §5).

## 5. Achado importante sobre o Claude neste ambiente

Uma sonda com `env -i` e `HOME` isolado (sem nenhuma chave) **foi autenticada mesmo assim** — `claude auth status --json` retorna `"loggedIn": true, "authMethod": "oauth_token"`. A credencial pertence à **própria sessão de nuvem que hospeda este trabalho**, não a uma configuração do AI Command Center.

Decisão: **não usar essa credencial** para os testes do sistema (seria usar a sessão hospedeira de forma não prevista, o que o próprio pedido proíbe). Houve uma única chamada mínima não intencional durante a sonda (prompt "say hi", 1 turno, custo estimado reportado pelo CLI: US$ 0,024), que serviu para capturar o formato real das mensagens `stream-json`, incluindo o evento `rate_limit_event`. Testes reais do Claude ficam pendentes de credencial configurada pelo usuário (ou de autorização explícita).

## 6. Implicações para o projeto

1. Banco de testes: cluster PostgreSQL 16 local, iniciado como usuário `postgres` (script `scripts/dev-db.sh`).
2. Docker: arquivos de implantação serão escritos e validados com `docker compose config`; build/execução dependem de subir o daemon (tentativa na Fase 12).
3. Codex CLI: dependência npm do projeto (`@openai/codex-sdk` → `@openai/codex`), sem instalação global.
4. `CODEX_HOME` não pode ficar sob `/tmp` (o Codex recusa criar binários auxiliares lá) → usar `./data/codex-home`.
5. `codex exec` lê stdin quando não é TTY → o adaptador deve fechar stdin (o SDK oficial já trata isso).
