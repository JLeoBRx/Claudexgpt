# 05 — Plano de implementação

> Fase 1 · Cada fase termina com: testes executados, documentação do que foi feito, ADRs, atualização de `ESTADO_DO_PROJETO.md` e lista de pendências. Commit por fase.

| Fase | Entregas | Testes ao final |
|---|---|---|
| **1 — Arquitetura e planejamento** | Análise do ambiente, pesquisa oficial, arquitetura, riscos, ADRs, este plano | Revisão dos documentos; sondas reais de custo zero |
| **2 — Backend e banco** | Monorepo (npm workspaces), config com validação (zod), logging com redação, migrações SQL, repositórios, fila persistente com leases, API Fastify + autenticação, eventos (LISTEN/NOTIFY), CLI `aicc` | Unitários (config, redação) + integração com PostgreSQL real (migrações, fila concorrente, leases, auth) |
| **3 — Claude Code** | Adaptador `claude_code` sobre o Agent SDK: streaming, normalização, `rate_limit_event`, custo, retomada, hook `PreToolUse` com política, MCP de coordenação em processo, health check (`claude auth status`) | Normalizador/classificador com mensagens reais capturadas; teste live condicionado a credencial |
| **4 — OpenAI** | Adaptador `openai_api` (Responses API, Structured Outputs, function tools, `web_search` com citações, cabeçalhos de limite, retries próprios) | `fetch` injetado com respostas no formato real (200/429/401/503); **real**: 401 com chave inválida |
| **5 — Codex** | Adaptador `codex_cli` (Codex SDK, sandbox por tipo de tarefa, ambiente mínimo, `outputSchema`, aborto antecipado em 401), health (`codex login status`) | Binário falso reproduzindo JSONL real; **real**: execução sem credencial → `auth` |
| **6 — Comunicação** | Conversas, mensagens, tarefas de resposta, delegações com dependências, limites anti-loop | Cenários 2, 3, 4 |
| **7 — Memória** | Projetos, entradas de memória, busca full-text/trigram, ContextBuilder | Busca, montagem de contexto |
| **8 — Fallback** | Classificador central, backoff, circuit breaker, HealthMonitor, checkpoints automáticos, handoff, recuperação de leases, retorno do coordenador | Cenários 7, 8, 9, 10, 11, 13 |
| **9 — Pesquisa** | ResearchService (cache, deduplicação, validade), SearchProvider OpenAI, confiabilidade, sanitização contra injection | Cenário 6 + injection |
| **10 — Interface** | Painel React: Dashboard, Conversas, Tarefas, Provedores, Memória/Pesquisa, Aprovações, Configurações; tempo real | Build + verificação visual com navegador headless |
| **11 — Segurança e testes** | Políticas por agente, PathGuard, CommandGuard, aprovações, auditoria; os 14 cenários obrigatórios | Suite completa; relatório simulado × real |
| **12 — Documentação e implantação** | Dockerfile, docker-compose, `.env.example`, guia de operação, estado final | `docker compose config`; build se o daemon subir |

## Matriz dos 14 testes obrigatórios

| # | Cenário | Tipo planejado nesta sessão |
|---|---|---|
| 1 | Claude executando uma tarefa | Simulado (orquestração) + contrato com formato real; **live pendente de credencial** |
| 2 | ChatGPT recebendo tarefa delegada | Simulado |
| 3 | Claude enviando mensagem ao ChatGPT | Simulado |
| 4 | ChatGPT respondendo ao Claude | Simulado |
| 5 | Compartilhamento de arquivos | Simulado + sistema de arquivos real |
| 6 | Compartilhamento de pesquisas | Simulado (cache real no PostgreSQL) |
| 7 | Salvamento de checkpoints | Real (PostgreSQL) com provedor simulado |
| 8 | Rate limit do Claude | Simulado com evento real capturado (`rate_limit_event` `rejected`) |
| 9 | Transferência automática para ChatGPT | Simulado |
| 10 | Recuperação de tarefa interrompida | Real (lease expirado / reinício de worker) com provedor simulado |
| 11 | Retorno do Claude após indisponibilidade | Simulado (relógio controlado) |
| 12 | Revisão de código pelo Codex | Simulado + contrato com binário falso; **live pendente de credencial** |
| 13 | Persistência após reinicialização | Real (PostgreSQL, novo processo) |
| 14 | Controle de permissões | Real (PolicyEngine, PathGuard, CommandGuard, aprovações) |

Testes **reais executáveis sem custo** nesta sessão: OpenAI com chave inválida → `auth`; Codex sem credencial → `auth`; `codex login status`.
Testes **live** (geram respostas reais) ficam prontos e são habilitados com `AICC_LIVE_TESTS=1` + credenciais.

## Critério de "concluído"

Uma fase só é marcada concluída com testes passando e pendências registradas. Funcionalidade não testada ou dependente de credencial é declarada como tal.
