# 04 — Riscos e mitigações

> Fase 1 · Probabilidade (P) e Impacto (I): Baixo/Médio/Alto.

| # | Risco | P | I | Mitigação |
|---|---|---|---|---|
| R1 | **Uso de assinatura Claude Max por automação** violar a política da Anthropic ("ordinary, individual usage"; desenvolvedores não podem intermediar credenciais claude.ai) | M | A | Modo padrão `api_key`. Modo `claude_login` opcional, com login feito pelo próprio usuário no binário oficial; o sistema nunca lê/armazena tokens; aviso explícito na UI e na documentação (ADR-0003) |
| R2 | Mesma preocupação para Codex com login ChatGPT | M | M | `CODEX_API_KEY` recomendado (documentação oficial: "recommended default for automation"); login ChatGPT apenas se o usuário optar, feito por ele com `codex login` |
| R3 | Confundir categorias de erro (ex.: tratar 401 como rate limit e ficar re-tentando, ou tratar `insufficient_quota` como temporário) | M | A | Classificador central com fontes estruturadas primeiro (campos `error`, `status`, `code`, `rate_limit_event`) e texto por último; testes com formatos reais capturados |
| R4 | Formatos dos SDKs/CLIs mudarem (versões evoluem rápido: Claude Code 2.1.x, Codex 0.173) | A | M | Versões fixadas no `package-lock`; normalizadores isolados por adaptador; testes de contrato com fixtures; campos desconhecidos ignorados com segurança |
| R5 | Codex reporta erros apenas como texto | A | M | Padrões conservadores; categoria `unknown` → retry limitado → fallback; aborto antecipado em 401 |
| R6 | Loops infinitos ou explosão de custos entre agentes | M | A | Limites por conversa/tarefa/delegação/iteração, orçamento por tarefa/provedor/dia, detecção de repetição, aprovação humana ao exceder orçamento |
| R7 | Perda de contexto no handoff (o próximo agente refaz ou desfaz trabalho) | M | M | Checkpoint com todo-list do agente + arquivos alterados + manifesto; instrução explícita de verificação; revisão opcional por outro agente |
| R8 | Dois agentes escrevendo no mesmo workspace simultaneamente | M | M | Lock por workspace para tarefas de escrita; tarefas de leitura (revisão) podem rodar em paralelo |
| R9 | Prompt injection via pesquisa externa levando a comandos perigosos | M | A | Sanitização, delimitação de conteúdo não confiável, política de comandos independente do modelo, aprovação humana para destrutivos, sem execução derivada de conteúdo externo |
| R10 | Vazamento de segredos em logs, eventos persistidos ou ambiente de processos filhos | M | A | Redação em logs e persistência; ambiente mínimo nos filhos; segredos nunca no banco; testes de redação |
| R11 | Agente executar comando administrativo/destrutivo | M | A | Hook `PreToolUse` + `CommandGuard` + sandbox do Codex + ferramentas próprias para o ChatGPT; nunca `bypassPermissions`/`danger-full-access`; auditoria |
| R12 | Fila presa por worker que morreu no meio da execução | M | M | Leases com heartbeat; varredura periódica e na inicialização; checkpoints |
| R13 | Estimativas de custo imprecisas | A | B | Custos marcados com a origem (`provider_reported`, `estimated`, `subscription_included`, `unknown`); preços configuráveis pelo usuário; nada inventado |
| R14 | Este ambiente não tem credenciais → testes reais limitados | A | M | Testes de custo zero reais (401); testes de contrato com formatos reais; testes "live" prontos e condicionados a credenciais; relatório distingue simulado × real |
| R15 | Docker não disponível no ambiente de desenvolvimento | A | B | `docker compose config` para validação; tentativa de subir `dockerd`; execução nativa documentada |
| R16 | Escopo muito grande para entrega única | A | A | Fases com testes e commits; pendências registradas em `ESTADO_DO_PROJETO.md`; nada parcial apresentado como pronto |
| R17 | Retomada de sessão do provedor inválida após troca de máquina/versão | M | B | Sessão do provedor é otimização; se `resume` falhar, recomeça com o pacote de contexto do nosso banco |
