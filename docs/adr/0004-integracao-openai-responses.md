# ADR-0004 — ChatGPT via OpenAI Responses API

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Decisão
SDK oficial `openai` com `responses.create`: Structured Outputs (`text.format: json_schema`, strict) para o protocolo comum; *function tools* para as ferramentas de coordenação e de workspace (executadas por nós, sob a política); ferramenta nativa `web_search` com `include: ["web_search_call.action.sources"]` para pesquisas com citações. `maxRetries: 0` no SDK e retry próprio (recomendação oficial), respeitando `Retry-After`. Cabeçalhos `x-ratelimit-*` alimentam o monitor. A assinatura ChatGPT **não** é usada (faturamento separado).

## Consequências
+ Controle total do loop de ferramentas e da política de segurança.
+ Citações estruturadas para a memória de pesquisa.
− O ChatGPT não tem shell: em tarefas de implementação ele lê/escreve arquivos por ferramentas nossas, sem executar testes (o roteador considera isso na afinidade).
