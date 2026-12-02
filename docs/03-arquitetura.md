# 03 — Arquitetura do AI Command Center

> Fase 1 · Documento vivo: alterações relevantes geram ADR em `docs/adr/`.

## 1. Princípios

1. **Infraestrutura antes de interface.** O núcleo é um orquestrador persistente; a UI é um cliente da API.
2. **Nenhum agente é insubstituível.** Agente = papel + capacidades + permissões; provedor = motor de execução. Qualquer agente pode ser trocado de provedor, e o papel de coordenador migra automaticamente.
3. **O estado vive no PostgreSQL, não nos provedores.** Histórico, checkpoints, memória e pesquisas são nossos; sessões dos provedores são apenas otimização (retomada) e nunca fonte de verdade.
4. **Integrações reais e honestas.** Só SDKs/CLIs oficiais. O provedor simulado existe apenas para testes, é rotulado `SIMULADO` em todo lugar e desligado por padrão.
5. **Falhas são classificadas, não genéricas.** Limite de uso ≠ autenticação ≠ rede ≠ erro da tarefa. Cada categoria tem política própria.
6. **Segurança por padrão.** Segredos só no ambiente; agentes com privilégio mínimo; ações destrutivas exigem humano; conteúdo externo é dado, nunca instrução.
7. **Limites explícitos.** Toda conversa, tarefa e delegação tem orçamento, número máximo de iterações e critério de conclusão.

## 2. Visão de componentes

```mermaid
flowchart LR
  subgraph UI[Painel React]
    D[Dashboard] --- C[Conversas] --- T[Tarefas] --- P[Provedores] --- M[Memória] --- A[Aprovações] --- S[Configurações]
  end
  UI -- REST + WebSocket --> API

  subgraph SRV[Servidor Node.js/TypeScript]
    API[API Fastify<br/>auth de sessão] --> SVC
    subgraph SVC[Serviços de domínio]
      ORC[Orquestrador<br/>roteador · planejador · revisão]
      FB[Fallback<br/>saúde · circuit breaker · backoff]
      BUS[Barramento de mensagens<br/>conversas · delegações · limites]
      MEM[Memória compartilhada]
      RES[Pesquisa centralizada<br/>cache · fontes · confiabilidade]
      SEC[Segurança<br/>políticas · aprovações · auditoria · redação]
      WS[Workspace<br/>arquivos · artefatos · manifestos]
      CK[Checkpoints & handoff]
    end
    W[Worker<br/>fila persistente · leases · recuperação] --> ORC
    W --> ADP
    subgraph ADP[Adaptadores de provedor]
      CA[claude_code<br/>Agent SDK]
      OA[openai_api<br/>Responses API]
      XA[codex_cli<br/>Codex SDK]
      SA[simulated<br/>somente testes]
    end
  end

  SVC <--> PG[(PostgreSQL<br/>estado · fila · memória · auditoria)]
  W <--> PG
  API <-- LISTEN/NOTIFY --> PG
  CA --> ANT[Claude Code binário oficial]
  OA --> OAI[api.openai.com]
  XA --> CDX[codex exec]
  WS --> FS[(Diretórios de workspace<br/>por projeto)]
```

Processos: `aicc api` (REST + WebSocket), `aicc worker` (consome a fila), `aicc all` (ambos, para desenvolvimento). API e worker podem escalar separadamente; eventos atravessam processos por `LISTEN/NOTIFY`.

## 3. Modelo de domínio

| Entidade | Papel |
|---|---|
| **Provider** (`providers`) | Instância de motor de execução: `kind` (`claude_code`, `openai_api`, `codex_cli`, `simulated`), configuração não secreta, **referência** à credencial (nome da variável de ambiente), estado de saúde, janelas de limite reportadas |
| **Agent** (`agents`) | Persona: nome, papel, provedor, modelo, matriz de afinidade por tipo de tarefa, perfil de permissões, prioridade manual, orçamento |
| **Project** (`projects`) | Objetivos, arquitetura, tecnologias, coordenador atual, diretório de workspace |
| **Task** (`tasks`) | Unidade de trabalho; também é o item da fila. Tipos: `planning`, `architecture`, `implementation`, `bugfix`, `code_review`, `testing`, `research`, `analysis`, `documentation`, `report`, `verification`, `general` |
| **TaskAttempt** (`task_attempts`) | Cada execução de uma tarefa por um agente: resultado, categoria de erro, custo, tokens |
| **TaskEvent** (`task_events`) | Histórico de execução normalizado (texto, ferramenta, arquivo, comando, todo, limite, retry, erro) |
| **Checkpoint** (`checkpoints`) | Snapshot: passos concluídos, restantes, lista de tarefas do agente, arquivos alterados, manifesto do workspace, sessão do provedor |
| **Handoff** (`handoffs`) | Transferência entre agentes: motivo, checkpoint, pacote de contexto |
| **Conversation / Message** | Threads entre agentes, usuário e orquestrador, com limites |
| **MemoryEntry** (`memory_entries`) | Conhecimento de projeto: objetivo, arquitetura, tecnologia, decisão, problema, próxima etapa, nota |
| **ResearchEntry** (`research_entries`) | Pergunta, resultado, resumo, fontes (URL, título, data), confiabilidade, agente descobridor, validade |
| **Artifact** (`artifacts`) | Arquivo compartilhado no workspace: caminho, hash, autor, tarefa |
| **ApprovalRequest** (`approvals`) | Ação que exige confirmação humana |
| **AuditLog** (`audit_log`) | Histórico append-only de alterações e decisões |
| **UsageRecord** (`usage_records`) | Tokens/custos por tentativa e por provedor |

Status de tarefa: `pending` (aguardando dependências) → `queued` → `running` → (`waiting` | `waiting_approval` | `interrupted` | `paused`) → `completed` | `failed` | `cancelled`.

## 4. Fluxo de execução de uma tarefa

```mermaid
sequenceDiagram
  participant U as Usuário/Agente
  participant API
  participant Q as Fila (tasks)
  participant W as Worker
  participant R as Roteador
  participant CB as ContextBuilder
  participant AD as Adaptador
  participant DB as PostgreSQL

  U->>API: cria tarefa
  API->>Q: INSERT status=queued
  W->>Q: claim (FOR UPDATE SKIP LOCKED + lease)
  W->>R: selecionar agente (capacidade, saúde, custo, limites, histórico, prioridade manual)
  R-->>W: agente + justificativa (persistida)
  W->>CB: montar contexto (tarefa, memória do projeto, checkpoint, mensagens, pesquisas, arquivos)
  W->>AD: run(request) com streaming
  loop eventos
    AD-->>W: evento normalizado
    W->>DB: task_events (+ checkpoint automático periódico)
  end
  AD-->>W: resultado estruturado (AgentTurnOutput)
  W->>DB: aplica ações: mensagens, delegações, achados, decisões, problemas
  W->>Q: completed | waiting | re-queue (continuação) | revisão
```

### Protocolo de saída comum (AgentTurnOutput)

Todos os provedores produzem o mesmo JSON (Structured Outputs na OpenAI, `outputFormat` no Claude, `outputSchema` no Codex):

```text
status            completed | in_progress | needs_input | blocked | failed
summary           resumo do que foi feito neste turno
result            entregável principal (markdown)
completed_steps[] / remaining_steps[] / files_changed[]
messages[]        {to, kind, content, expects_reply}
delegations[]     {to, task_type, title, description, acceptance_criteria[], depends_on[], wait_for_result}
findings[]        {question, answer, summary, sources[{url,title}], confidence}
decisions[]       {title, decision, rationale}
issues[]          {title, description, severity}
next_steps[]
review            {verdict, comments} | null
```

O esquema é "strict-compatible" (todos os campos obrigatórios, opcionais como `null`), aceito pelos três provedores.

## 5. Sistema de fallback automático

Mapeamento dos 12 passos pedidos:

| Passo | Componente |
|---|---|
| 1–3 Usuário solicita; Claude executa | API → fila → roteador escolhe `claude` |
| 4 Erro de limite/indisponibilidade | Adaptador recebe `rate_limit_event{status:'rejected'}` / `assistant.error='rate_limit'` / HTTP 429 |
| 5 Orquestrador identifica | `ErrorClassifier` → categoria + `retryAfter`/`resetsAt` |
| 6–8 Salva estado, concluído e pendente | `CheckpointService.capture(reason='interruption')` a partir do último todo-list do agente, eventos e diff do workspace |
| 9 Transfere para ChatGPT | `FallbackManager` → roteador exclui `claude`, escolhe próximo da cadeia; cria `handoff` |
| 10 ChatGPT recebe o contexto | `ContextBuilder` monta o **pacote de handoff** (tarefa, memória, checkpoint, arquivos, mensagens, motivo) |
| 11 ChatGPT continua | Nova tentativa com instrução "não refaça passos concluídos; verifique o estado e prossiga" |
| 12 Claude volta e reassume | `HealthMonitor` detecta fim do cooldown (`resetsAt`) → estado `available` → `CoordinatorService.restore()` devolve a coordenação com mensagem de handback |

### Taxonomia de erros e política

| Categoria | Exemplos | Mesma tentativa? | Fallback? | Estado do provedor |
|---|---|---|---|---|
| `rate_limit` | 429 temporário, `slow_down` | Sim, se espera ≤ limite inline (90 s) | Se espera longa ou tentativas esgotadas | `rate_limited` até `retryAt` |
| `usage_limit` | Janela 5h/semanal da assinatura | Não | **Imediato** | `usage_limited` até `resetsAt` |
| `quota_exhausted` | `insufficient_quota`, créditos/gasto | Não | Imediato + alerta | `quota_exhausted` (ação humana) |
| `overloaded` / `server_error` | 529/503/500 | Sim, backoff exponencial + jitter (até 3) | Depois das tentativas | `degraded` → circuit breaker |
| `network` | ECONNRESET, DNS, timeout de conexão | Sim, backoff | Depois das tentativas | `degraded`/`unavailable` |
| `auth` | 401/403, login expirado | **Não** | Imediato + alerta | `auth_error` (ação humana) |
| `invalid_request` | 400, modelo inexistente, contexto longo | Não | Uma vez | inalterado |
| `timeout` | Tempo máximo da execução | Não | Sim, com checkpoint | inalterado |
| `budget_exceeded` | Limite de custo/turnos **nosso** | Não | Não — pausa para decisão humana | inalterado |
| `task_failure` | Agente terminou mas a tarefa falhou (testes, bloqueio) | Não | **Não** (não é falha do provedor) — revisão/segunda opinião | inalterado |
| `cancelled` | Usuário ou desligamento | — | Re-enfileira ao reiniciar | inalterado |

Backoff: `delay = min(teto, base·2^tentativa) · U(0,5..1)`, respeitando `Retry-After`/`resetsAt` como mínimo. Circuit breaker por provedor: N falhas consecutivas → aberto por cooldown → meio-aberto → fecha no primeiro sucesso.

### Recuperação de interrupções (crash/reinício)

- Cada execução mantém um **lease** renovado por heartbeat. Lease expirado ⇒ tarefa `interrupted` ⇒ re-enfileirada com o último checkpoint.
- Na inicialização, o worker varre leases órfãos (persistência após reinicialização).
- Tarefas `interrupted` sem agente disponível aguardam; o agendador re-enfileira quando algum provedor volta.

## 6. Comunicação entre agentes

- **Conversas** (`conversations`) agrupam mensagens por tarefa-raiz ou tópico. Participantes: agentes, usuário, orquestrador.
- **Tipos de mensagem:** `message`, `request_analysis`, `question`, `challenge` (questionar decisão), `second_opinion`, `review_request`, `review`, `delegation`, `result`, `answer`, `error_report`, `handoff`, `handback`, `conclusion`.
- Mensagem com `expects_reply=true` gera uma **tarefa de resposta** para o destinatário; a tarefa do remetente fica `waiting` e é retomada com a resposta no contexto. Delegações com `wait_for_result` funcionam igual.
- **Ferramentas de coordenação durante a execução:** o Claude recebe um servidor MCP em processo (Agent SDK) e o ChatGPT recebe *function tools* com as mesmas operações: consultar memória, consultar pesquisas, registrar achado, ler/listar/escrever arquivos do workspace (com política). O Codex usa o protocolo de saída estruturada.
- **Anti-loop:** limite de mensagens por conversa (padrão 30), de idas-e-voltas entre o mesmo par (6), de profundidade de delegação (3), de subtarefas por tarefa (10), de iterações por tarefa (8), orçamento por conversa e por tarefa, detecção de mensagens repetidas, e encerramento explícito por `conclusion`. Ao atingir o limite, novas perguntas viram mensagens informativas e o agente é instruído a concluir com o que tem.

## 7. Orquestrador

**Seleção de agente** — filtros rígidos e depois pontuação:

1. Filtros: agente habilitado; provedor `available`/`degraded` e fora de cooldown; orçamento diário restante; limite de concorrência; não excluído da tarefa (ex.: quem acabou de falhar); revisor ≠ autor; permissões compatíveis com o tipo da tarefa.
2. Pontuação: `0,40·afinidade(tipo) + 0,20·prioridade_manual + 0,20·taxa_de_sucesso(histórico, suavizada) − 0,10·custo_relativo − 0,10·carga_atual`, com penalidade para provedor `degraded`.
3. Agente fixado manualmente na tarefa vence (se disponível; senão a fixação é respeitada como preferência e registrada).
4. A decisão e a decomposição da pontuação são persistidas (`routing_decisions`) e exibidas na UI.

**Decomposição:** tarefas complexas (ou `decompose=true`) vão primeiro ao coordenador como `planning`; as `delegations` retornadas viram subtarefas com dependências (`depends_on`). A tarefa-pai aguarda e é retomada para síntese.

**Validação:** `requires_review` cria tarefa `code_review`/`verification` para outro agente (Codex preferido para código, ChatGPT para pesquisa). `changes_requested` gera iteração de correção para o autor (máx. 2 ciclos).

**Coordenação:** cada projeto tem `coordinator_agent_id`; a preferência global é `claude → chatgpt → codex` (configurável).

## 8. Memória compartilhada

- **Projetos:** `projects` + `memory_entries` (`objective`, `architecture`, `technology`, `decision`, `issue`, `next_step`, `note`, `summary`) com status e autoria.
- **Conversas:** `conversations`, `messages` (inclui solicitações do usuário, respostas, delegações, conclusões).
- **Operacional:** `tasks`, `task_attempts`, `task_events`, `checkpoints`, `handoffs`, `provider_errors`, `usage_records`.
- **Busca:** full-text (`tsvector` com configuração `simple`, adequada a PT/EN) + `pg_trgm` para similaridade. Interface `MemorySearch` permite acrescentar `pgvector` sem mudar chamadores (ADR-0010).

## 9. Pesquisa centralizada

- `ResearchService.lookup(pergunta)` consulta o cache (igualdade normalizada → similaridade trigram → full-text) e devolve entradas **válidas** (não expiradas, confiabilidade ≥ limiar) antes de qualquer nova busca.
- `SearchProvider` independente de modelo: `openai_web_search` (Responses API + `web_search`, com `url_citation` e lista de fontes) e espaço para outros (ex.: Brave Search API) via configuração.
- Cada registro guarda: pergunta original, resultado, resumo, fontes (URL, título, data de acesso), data da consulta, confiabilidade estimada (heurística documentada: domínio oficial, número de fontes independentes, recência, confiança declarada) e agente descobridor.
- **Proteção contra prompt injection:** conteúdo externo é sanitizado (caracteres invisíveis, padrões de instrução/comandos), marcado com delimitadores de "dado não confiável" no contexto dos agentes, e nunca dispara ações. Conteúdo sinalizado reduz a confiabilidade e fica em quarentena.

## 10. Segurança

| Requisito | Implementação |
|---|---|
| Credenciais | Somente em variáveis de ambiente (`.env`, nunca versionado). O banco guarda **referências** (`credential_ref = "OPENAI_API_KEY"`), nunca valores |
| Nunca expor chaves | API/UI mostram só "configurada / ausente / inválida" |
| Logs sem segredos | `pino` com `redact` + redator textual (padrões `sk-…`, `sk-ant-…`, `Bearer …`, valores exatos dos segredos carregados) aplicado também ao que é persistido |
| Permissões por agente | Perfil: leitura/escrita de arquivos (raízes permitidas), shell (`none`/`restricted`/`standard`), rede, delegação, tipos de tarefa, custo máximo |
| Controle de arquivos | `PathGuard`: resolve caminho real, bloqueia fuga por `..`/symlink, protege `.env`, chaves, `.git/config` |
| Ações destrutivas | `CommandGuard` classifica comandos: proibidos (sudo, mkfs, `curl … \| sh`, alteração de sistema) → negados; destrutivos (rm, `git reset --hard`, push forçado) → `approvals` (humano) |
| Aplicação | Claude: hook `PreToolUse` + `disallowedTools` + `canUseTool`; Codex: sandbox `read-only`/`workspace-write` sem rede; ChatGPT: as ferramentas são nossas e passam pela política |
| Isolamento | Workspace por projeto; processos filhos com ambiente mínimo (sem `DATABASE_URL` nem chaves de outros provedores); worker não-root no Docker |
| Histórico de alterações | `audit_log` append-only (trigger impede UPDATE/DELETE) + manifesto de arquivos por checkpoint |
| Acesso ao painel | Usuário administrador; sessões com token aleatório (hash no banco), cookie `HttpOnly`/`SameSite=Strict`, limitação de tentativas de login |

## 11. API e tempo real

REST em `/api/*` (tarefas, agentes, provedores, conversas, memória, pesquisa, aprovações, configurações, auditoria, métricas) e WebSocket em `/ws` com eventos `task.*`, `message.created`, `provider.status`, `approval.*`, `checkpoint.created`, `handoff.created`.

## 12. Implantação

`docker-compose.yml`: `postgres` (`pgvector/pgvector:pg16`), `api` e `worker` (mesma imagem, comandos diferentes), volumes para dados, workspaces, `CODEX_HOME` e `~/.claude` (login de assinatura opcional feito pelo próprio usuário dentro do contêiner).

## 13. Extensibilidade

Novo provedor = nova classe que implementa `ProviderAdapter` (`run`, `checkHealth`, `classifyError`, `capabilities`) + registro no `ProviderRegistry`. Nenhuma outra camada muda: roteador, fallback, memória e UI operam sobre a interface.
