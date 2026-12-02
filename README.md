# AI Command Center

Sistema multiagente que coordena **Claude (Claude Code)**, **ChatGPT (OpenAI API)** e **Codex (Codex CLI)** como uma equipe: fila persistente, memória compartilhada, pesquisa centralizada com fontes, comunicação registrada entre agentes, revisão cruzada e **fallback automático com continuidade** quando um provedor atinge limite de uso ou fica indisponível.

```
Usuário → Tarefa → Orquestrador escolhe o agente (capacidade, disponibilidade, custo, limites, histórico, prioridade manual)
        → Agente executa (SDK/CLI oficial) com checkpoints automáticos
        → Limite de uso? estado salvo → handoff com contexto → próximo agente continua
        → Provedor volta → reassume a coordenação
```

## Destaques

- **Integrações oficiais e reais**: Claude Agent SDK (binário oficial do Claude Code), OpenAI Responses API (`web_search` com citações), Codex SDK (`codex exec`). Sem respostas fictícias: o provedor simulado existe só para testes/demonstração e é rotulado **SIMULADO** em toda parte.
- **Fallback que não confunde erros**: limite de uso, rate limit, cota/billing, autenticação, rede, sobrecarga e falha da própria tarefa têm políticas diferentes (retry com backoff, handoff imediato, alerta humano ou pausa).
- **Continuidade**: checkpoints com passos concluídos/restantes, lista de tarefas do agente, arquivos alterados e sessão do provedor; recuperação de workers que caíram; persistência total no PostgreSQL.
- **Comunicação entre agentes** com limites anti-loop, delegação com dependências, perguntas, questionamentos, segunda opinião e revisão.
- **Segurança**: segredos só no `.env`, redação em logs e dados, permissões por agente, guardas de caminho e comando, aprovação humana de uso único para ações destrutivas, auditoria imutável, isolamento de processos.
- **Painel** React em tempo real: dashboard, tarefas, conversas, monitor de provedores (limites e consumo), memória/pesquisas, aprovações, configurações e auditoria.

## Início rápido

Docker:

```bash
cp .env.example .env
```

```bash
docker compose up -d --build
```

Sem credenciais, veja tudo funcionando no **modo demonstração** (agentes simulados): [docs/OPERACAO.md §5](docs/OPERACAO.md).

## Documentação

| Documento | Conteúdo |
|---|---|
| [Estado do projeto](docs/ESTADO_DO_PROJETO.md) | Fases, o que foi feito, pendências |
| [Operação](docs/OPERACAO.md) | Instalação, credenciais e logins, Docker, painel, novos provedores |
| [Testes](docs/TESTES.md) | Os 14 testes obrigatórios — simulados × reais — e resultados |
| [Segurança](docs/SEGURANCA.md) | Controles e limitações conhecidas |
| [01 Ambiente](docs/01-analise-ambiente.md) · [02 Integrações](docs/02-pesquisa-integracoes.md) · [03 Arquitetura](docs/03-arquitetura.md) · [04 Riscos](docs/04-riscos.md) · [05 Plano](docs/05-plano-implementacao.md) | Fase 1 |
| [ADRs](docs/adr/) | Decisões arquiteturais (0001–0012) |

## Estrutura

```
server/   Node.js + TypeScript: API (Fastify), worker, orquestrador, adaptadores, segurança, migrações, testes
web/      Painel React + Vite
docs/     Arquitetura, ADRs, operação, testes, segurança
scripts/  PostgreSQL local para desenvolvimento
```
