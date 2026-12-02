# ADR-0011 — Autenticação do painel e proteção CSRF

- **Status:** Aceita · **Data:** 2026-12-02 · **Fase:** 2

## Decisão
- Um usuário administrador definido no ambiente (`AICC_ADMIN_USER` + `AICC_ADMIN_PASSWORD_HASH`, scrypt N=2^15). Senha em texto puro (`AICC_ADMIN_PASSWORD`) aceita **somente fora de produção**.
- Sessão = token aleatório de 256 bits; o banco guarda apenas o SHA-256 (`admin_sessions`). Cookie `HttpOnly`, `SameSite=Strict`, `Secure` em produção/HTTPS.
- CSRF: requisições que alteram estado autenticadas por cookie exigem o cabeçalho `x-aicc-csrf: 1` (não pode ser enviado entre sites sem preflight CORS, e o servidor não habilita CORS).
- Clientes de API podem usar `Authorization: Bearer <token>` (token devolvido apenas com `tokenInBody: true`).
- Limitação de tentativas de login por IP (10 em 15 min, em memória por processo) + auditoria de falhas.
- Cabeçalhos de segurança: CSP restritiva, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`.

## Consequências
+ Vazamento do banco não revela sessões utilizáveis.
− Limitação de login é por processo (suficiente para uma instância de API; documentado).
