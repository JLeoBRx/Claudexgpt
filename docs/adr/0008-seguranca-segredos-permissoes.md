# ADR-0008 — Segredos por referência, política por agente e aprovação humana

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 1

## Decisão
- Segredos apenas em variáveis de ambiente; o banco guarda `credential_ref` (nome da variável). Cadastro de provedores pela UI nunca recebe valores de chave.
- Redação em duas camadas: `pino.redact` (campos) + redator textual (padrões e valores exatos dos segredos carregados), aplicado a logs **e** a tudo que é persistido (eventos, erros, mensagens).
- `PolicyEngine` único avalia toda ação de agente (arquivo, comando, rede, delegação) contra o perfil do agente → `allow` / `deny` / `require_approval`.
- `PathGuard` (raízes permitidas, realpath, arquivos protegidos) e `CommandGuard` (proibidos × destrutivos × permitidos).
- Aprovação humana registrada em `approvals`; concessão de uso único vinculada à ação exata.
- Processos filhos recebem ambiente mínimo explícito.
- `audit_log` append-only por trigger.

## Consequências
+ Comprometimento de um agente não expõe chaves de outros provedores nem o banco.
− Alguns fluxos ficam mais lentos (aprovação humana) — intencional.
