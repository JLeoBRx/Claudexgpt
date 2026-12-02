# ADR-0012 — Roteamento explicável e cadeia de fallback manual decisiva

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 8

## Contexto
Nos testes de cenário, após o limite do Claude numa tarefa de implementação, a pontuação automática escolhia o Codex (maior afinidade), contrariando a ordem de fallback configurada pelo usuário (`claude → chatgpt → codex`). O pedido exige que o usuário possa alterar prioridades manualmente.

## Decisão
- Filtros rígidos primeiro (disponibilidade com janela de reset, permissões, concorrência, orçamento, exclusões, revisor ≠ autor).
- Pontuação transparente persistida em `routing_decisions` (afinidade, prioridade manual, histórico com suavização de Laplace, custo, carga, preferência por tipo, coordenador, saúde, capacidade de pesquisa, continuidade).
- Em um *handoff*, a **cadeia de fallback configurada** soma +0,50 / +0,25 / +0,10 (1º/2º/demais) — suficiente para prevalecer sobre a afinidade: a configuração humana manda.
- Agente fixado manualmente na tarefa vence sempre que elegível.
- Retentativas no mesmo agente só voltam à fila depois do cooldown do provedor (evita troca desnecessária de agente).
- Limite de tentativas conta **falhas**; continuações são limitadas por `maxIterations`.

## Consequências
+ Comportamento previsível e auditável ("por que este agente?").
− Pesos são heurísticos; ajustáveis por configuração e documentados.
