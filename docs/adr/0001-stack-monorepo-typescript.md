# ADR-0001 — Monorepo Node.js/TypeScript + React

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Contexto
O usuário sugeriu Node.js/TypeScript, React, PostgreSQL, REST/WebSocket e Docker. Os SDKs oficiais do Claude Agent SDK e do Codex SDK existem em TypeScript; a OpenAI mantém o SDK `openai` para Node.

## Decisão
Monorepo com **npm workspaces**: `server/` (Node 22, TypeScript ESM, Fastify, `pg`, `zod`, `pino`, `vitest`) e `web/` (React + Vite + TypeScript). Sem ORM: SQL explícito com migrações versionadas, para controle fino de locks (`FOR UPDATE SKIP LOCKED`), índices e triggers.

## Consequências
+ Um único idioma em todo o sistema; tipos compartilhados entre adaptadores.
+ SDKs oficiais usados diretamente.
− SQL manual exige disciplina de testes de integração (feitos contra PostgreSQL real).
