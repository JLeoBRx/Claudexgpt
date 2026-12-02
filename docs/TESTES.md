# Relatório de testes

> Última execução: 2026-12-02 · `npm test` (servidor) com testes reais de custo zero habilitados:
> **116 aprovados, 3 pulados (live — exigem credenciais), 0 falhas** em 17 arquivos.

## Legenda

| Tipo | Significado |
|---|---|
| **REAL** | Executado contra o componente real: PostgreSQL real, sistema de arquivos real, API/CLI real do provedor |
| **REAL (custo zero)** | Provedor real, mas sem gerar tokens (credencial inválida/ausente) — valida o caminho de erro |
| **SIMULADO** | Orquestração real (worker, motor, roteador, política, PostgreSQL) com o provedor **simulado** rotulado; quando há falha de provedor, o simulado usa o **formato real** capturado e o parser/classificador reais |
| **CONTRATO** | Adaptador real alimentado com mensagens no formato oficial (capturado ou documentado), sem rede |
| **LIVE (pendente)** | Pronto, mas não executado nesta sessão: precisa de credenciais do usuário |

## Os 14 testes obrigatórios

| # | Cenário | Tipo | Onde | Resultado |
|---|---|---|---|---|
| 1 | Claude executando uma tarefa | SIMULADO + CONTRATO (stream real do Claude Code capturado) | `scenarios/communication.test.ts`, `contract/claude.test.ts` | ✅ · **LIVE pendente** (`live/providers-live.test.ts`) |
| 2 | ChatGPT recebendo uma tarefa delegada | SIMULADO | `scenarios/communication.test.ts` | ✅ |
| 3 | Claude enviando uma mensagem ao ChatGPT | SIMULADO | `scenarios/communication.test.ts` | ✅ |
| 4 | ChatGPT respondendo ao Claude (diálogo completo do exemplo, 5 falas) | SIMULADO | `scenarios/communication.test.ts` | ✅ |
| 5 | Compartilhamento de arquivos | SIMULADO + REAL (disco, artefatos, `PathGuard`) | `scenarios/communication.test.ts` | ✅ |
| 6 | Compartilhamento de pesquisas (cache, fontes, confiabilidade, sem repetição) | SIMULADO + REAL (PostgreSQL) | `scenarios/communication.test.ts` | ✅ |
| 7 | Salvamento de checkpoints | REAL (PostgreSQL, manifesto em disco) com provedor simulado | `scenarios/fallback.test.ts` | ✅ |
| 8 | Simulação de rate limit do Claude | SIMULADO com `rate_limit_event` **no formato real** → parser real → `usage_limit` (não `auth`/`network`) | `scenarios/fallback.test.ts` | ✅ |
| 9 | Transferência automática para o ChatGPT (com contexto: passos concluídos/restantes, arquivos) | SIMULADO | `scenarios/fallback.test.ts` | ✅ |
| 10 | Recuperação de tarefa interrompida (lease expirado de worker "morto" e desligamento gracioso) | REAL (PostgreSQL, leases) com provedor simulado | `scenarios/fallback.test.ts` | ✅ |
| 11 | Retorno do Claude após indisponibilidade (coordenação volta, novas tarefas voltam ao Claude) | SIMULADO (janela de reset real de ~2 s) | `scenarios/fallback.test.ts` | ✅ |
| 12 | Revisão de código pelo Codex (somente leitura; pede correção; Claude corrige; Codex aprova) | SIMULADO com eventos **no formato real** do Codex + CONTRATO do Codex SDK real com binário falso | `scenarios/review-permissions.test.ts`, `contract/codex.test.ts` | ✅ · **LIVE pendente** |
| 13 | Persistência após reinicialização (nova instância continua a fila) | REAL (PostgreSQL, novo `App`) | `scenarios/fallback.test.ts` | ✅ |
| 14 | Controle de permissões (comandos, caminhos, segredos, SSRF, aprovação de uso único, auditoria) | REAL | `scenarios/review-permissions.test.ts`, `unit/guards.test.ts` | ✅ |

## Testes reais executados nesta sessão

| Teste | Resultado |
|---|---|
| OpenAI API real com chave inválida | HTTP 401 `invalid_api_key` → categoria `auth`, não re-tentável, sem vazar a chave |
| Codex CLI real (binário oficial 0.173.0) sem login | `turn.failed`/401 → categoria `auth` com **aborto antecipado em ~1,2 s** (o CLI sozinho levaria ~20 s re-tentando) |
| `codex login status` real | "Not logged in" → health check `not_logged_in` |
| Codex SDK real (`@openai/codex-sdk`) com binário falso | argumentos (`--sandbox read-only`, `approval_policy="never"`, `--output-schema`, `--cd`) e **ambiente sem `OPENAI_API_KEY`/`DATABASE_URL`** verificados |
| Implantação Docker real (`docker compose`, `NODE_ENV=production`) | imagem construída; PostgreSQL + API + worker; login com hash scrypt; tarefa enfileirada e marcada "aguardando agente disponível" (sem credenciais); painel servido |
| Painel no navegador (Playwright, claro e escuro) | todas as páginas renderizadas sem erros de JavaScript (modo demonstração) |

## Não executado (pendente de credenciais do usuário)

`test/live/providers-live.test.ts` roda uma tarefa real por agente, de ponta a ponta:

```bash
cd server
AICC_LIVE_TESTS=1 ANTHROPIC_API_KEY=... OPENAI_API_KEY=... CODEX_API_KEY=... npx vitest run test/live
```

Nesta sessão de nuvem o binário `claude` é autenticado pela **própria sessão hospedeira**; por isso o teste live do Claude não foi executado com essa credencial (ver `01-analise-ambiente.md` §5).

## Bugs encontrados pelos testes e corrigidos

| Bug | Como apareceu |
|---|---|
| Limite de tentativas contava continuações bem-sucedidas | cenário de limite de conversa terminava em `failed` |
| Roteador ignorava a cadeia de fallback configurada | fallback do Claude ia para o Codex em vez do ChatGPT |
| Retry voltava à fila antes do cooldown do provedor | corrida no teste de 429 |
| `node script.js` permitido em tarefa somente leitura | teste de permissões |
| Efeito React retornando valor → tela em branco | verificação visual |
| Build novo do painel não era servido (`wildcard: false`) | verificação visual |
| Resposta idêntica a pergunta diferente descartada como repetida | verificação visual (teste de regressão adicionado) |
| Hash `scrypt$…` corrompido pelo Docker Compose (interpolação de `$` no `.env`) | teste real com Docker (formato trocado para `:`) |
| Health check do worker usava HTTP (worker não serve HTTP) | teste real com Docker |
| Corrida: varredura de manutenção acordava a tarefa revisada antes de o veredito ser aplicado (ciclo de revisão extra) | execução repetida dos cenários sob carga (1 falha em 6); corrigido e validado em 8 execuções seguidas |

## Como executar

```bash
bash scripts/dev-db.sh start      # PostgreSQL 16 local para testes
cd server && npx vitest run       # suíte completa
AICC_ZERO_COST_REAL_TESTS=1 npx vitest run test/live/zero-cost-real.test.ts   # reais de custo zero (rede)
```
