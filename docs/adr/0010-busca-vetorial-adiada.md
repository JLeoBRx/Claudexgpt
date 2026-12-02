# ADR-0010 — Busca vetorial adiada, com caminho preparado

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Decisão
Busca inicial: full-text (`tsvector`, configuração `simple` para PT/EN) + `pg_trgm`. Interface `MemorySearch` abstrai a estratégia. A imagem Docker usa `pgvector/pgvector:pg16`; uma migração opcional futura adicionará colunas `embedding vector(N)` e um `EmbeddingProvider`, sem mudar chamadores.

## Consequências
+ Sem dependência de embeddings pagos agora; deduplicação de pesquisas já funciona por similaridade textual.
