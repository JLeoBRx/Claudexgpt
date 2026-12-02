# ADR-0002 — PostgreSQL como banco principal **e** fila persistente

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Contexto
É preciso fila persistente, checkpoints e recuperação de tarefas interrompidas. Sugestão: "Redis ou alternativa persistente adequada".

## Decisão
A própria tabela `tasks` é a fila. Consumo com `SELECT … FOR UPDATE SKIP LOCKED`, **leases** com heartbeat (`lease_owner`, `lease_expires_at`) e `available_at` para backoff. Notificação de novos itens e eventos de UI via `LISTEN/NOTIFY`.

## Alternativas
- Redis/BullMQ: rápido, mas o estado da fila poderia divergir do estado da tarefa (dois sistemas, sem transação comum) e a durabilidade depende de AOF/RDB.
- `pg-boss`: maduro, porém genérico; nossas regras (cooldown por provedor, handoff, leases ligados a checkpoints) ficariam espalhadas.

## Consequências
+ Transição de estado da tarefa e da fila na **mesma transação** → sem estados órfãos.
+ Um único serviço com estado para operar e fazer backup.
− Throughput menor que Redis — irrelevante para chamadas de LLM que duram segundos a minutos.
