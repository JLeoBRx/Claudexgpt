# ADR-0006 — Protocolo de comunicação entre agentes

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Contexto
Agentes de provedores diferentes precisam trocar mensagens, delegar, revisar e questionar, sem conversas infinitas.

## Decisão
1. **Saída estruturada comum (`AgentTurnOutput`)** em todos os provedores: status, resultado, passos concluídos/restantes, mensagens, delegações (com dependências), achados de pesquisa, decisões, problemas, revisão.
2. O **orquestrador** é o único que materializa essas ações (cria mensagens, tarefas de resposta, subtarefas, registros de memória) — agentes não escrevem diretamente no banco, o que permite aplicar limites e permissões num único ponto.
3. Ferramentas de coordenação durante a execução (memória, pesquisa, arquivos) via MCP em processo (Claude) e *function tools* (ChatGPT), com a mesma implementação.
4. Mensagens que esperam resposta viram **tarefas de resposta**; o remetente fica `waiting` e é retomado com a resposta.
5. Limites: mensagens por conversa, idas-e-voltas por par, profundidade de delegação, subtarefas por tarefa, iterações por tarefa, orçamento, detecção de repetição e encerramento por `conclusion`.

## Consequências
+ Comunicação 100% registrada e consultável.
+ Independente de provedor (inclusive futuros).
− Comunicação é assíncrona por turnos (não streaming entre agentes) — adequado ao modelo de tarefas e mais fácil de limitar.
