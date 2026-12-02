# ADR-0009 — Provedor simulado explicitamente rotulado

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Contexto
O pedido proíbe "simular uma integração funcional usando respostas fictícias", mas exige testar fallback, rate limit e recuperação — impossível de forçar de forma determinística em provedores reais, e sem credenciais nesta sessão.

## Decisão
Provedor `simulated` com roteiro determinístico (ex.: "falhar com `usage_limit` na 1ª tentativa"), usado **somente** em testes e demonstrações:
- desabilitado por padrão (`AICC_ENABLE_SIMULATED_PROVIDER=false`);
- registros marcados `is_simulated=true`, selo **SIMULADO** na UI;
- relatório de testes separa simulado × real;
- erros simulados usam os **formatos reais capturados** dos provedores, para exercitar o mesmo classificador.

## Consequências
+ Lógica de orquestração testável de forma reprodutível.
+ Nenhuma confusão entre demonstração e integração real.
