# Guia de operação

## 1. Requisitos

- Node.js ≥ 22.12 e PostgreSQL ≥ 16 (execução nativa), **ou** Docker com Compose v2.
- Credenciais próprias de cada provedor que você quiser usar (abaixo). Nenhuma é obrigatória para subir o sistema; agentes sem credencial ficam indisponíveis e as tarefas aguardam outro agente.

## 2. Credenciais e autenticação (leia antes de configurar)

| Agente | Recomendado para automação | Alternativa | Observações |
|---|---|---|---|
| **Claude** | `CLAUDE_AUTH_MODE=api_key` + `ANTHROPIC_API_KEY` (Claude Console) | `CLAUDE_AUTH_MODE=claude_login`: você faz login **no binário oficial do Claude Code**, pelo fluxo da Anthropic, no HOME isolado do agente | A política da Anthropic orienta produtos/automação a usar chave de API e proíbe intermediar credenciais claude.ai; os limites da assinatura pressupõem uso individual comum. O sistema **nunca** lê, armazena ou repassa tokens claude.ai. |
| **ChatGPT** | `OPENAI_API_KEY` (plataforma OpenAI) | — | A assinatura ChatGPT **não** inclui créditos de API (faturamento separado). |
| **Codex** | `CODEX_AUTH_MODE=api_key` + `CODEX_API_KEY` | `CODEX_AUTH_MODE=chatgpt_login`: você executa `codex login` com o `CODEX_HOME` do sistema | Autenticação e limites do Codex são independentes dos da OpenAI API. |

### Login de assinatura (opcional)

Claude Code (o login fica no HOME isolado do agente; substitua `/data` pelo seu `AICC_DATA_DIR`):

```bash
HOME=/data/agent-home/claude npx claude auth login
```

Codex com conta ChatGPT:

```bash
CODEX_HOME=/data/codex-home npx codex login
```

No Docker, execute os mesmos comandos dentro do contêiner do worker (`docker compose exec worker sh`).
Verifique depois em **Provedores → Verificar agora (sem custo)**.

## 3. Execução com Docker (recomendado)

Crie o arquivo de configuração e edite-o:

```bash
cp .env.example .env
```

Gere o hash da senha do painel e cole em `AICC_ADMIN_PASSWORD_HASH`:

```bash
echo -n 'sua-senha-forte' | docker compose run --rm --no-deps api hash-password
```

Suba a pilha (PostgreSQL com pgvector, API e worker):

```bash
docker compose up -d --build
```

Abra http://127.0.0.1:8787. A porta fica ligada apenas a `localhost`; para acesso remoto use um proxy reverso com TLS e defina `AICC_PUBLIC_ORIGIN=https://...` (cookie `Secure`).

## 4. Execução nativa

```bash
npm install
```

```bash
bash scripts/dev-db.sh start
```

```bash
npm run build
```

```bash
cd server && node dist/cli.js all
```

Comandos da CLI (`node server/dist/cli.js <comando>`): `api`, `worker`, `all`, `migrate`, `seed`, `doctor` (status das credenciais sem exibir valores), `hash-password`, `demo`.

API e worker podem rodar em processos/máquinas separados apontando para o mesmo banco; eventos de tempo real atravessam processos via `LISTEN/NOTIFY`.

## 5. Modo demonstração (sem credenciais)

Liga os três agentes a provedores **SIMULADOS** (rotulados em toda a interface) e reproduz os cenários do projeto: diálogo entre agentes, limite de uso do Claude → transferência para o ChatGPT, revisão pelo Codex e aprovação humana. Use **um banco separado** (as ligações dos agentes são alteradas). Recusado em produção.

```bash
NODE_ENV=development AICC_ENABLE_SIMULATED_PROVIDER=true AICC_ADMIN_PASSWORD=senha-demo-123 \
DATABASE_URL=postgres://aicc:aicc_dev_password@127.0.0.1:54329/aicc_demo \
npx tsx server/src/cli.ts demo
```

## 6. Uso do painel

- **Tarefas → Nova tarefa**: título, descrição, tipo (ou automático), projeto, agente preferido (fixa enquanto disponível), prioridade, critérios de aceitação, orçamento, "dividir em subtarefas" (o coordenador planeja) e "exigir revisão" (outro agente valida).
- **Detalhe da tarefa**: linha do tempo ao vivo, tentativas (erro e categoria), **roteamento explicado** (pontuação de cada agente), checkpoints, transferências, subtarefas, mensagens; ações **Cancelar**, **Re-tentar**, **Transferir**.
- **Conversas**: mensagens entre agentes; envie uma mensagem a um agente (com "esperar resposta" cria uma tarefa de resposta).
- **Provedores**: disponibilidade, autenticação, limites reportados (janelas de 5 h/semana do Claude, cabeçalhos da OpenAI), consumo e erros; verificação sem custo; reiniciar estado; ativar/desativar.
- **Memória**: objetivos, arquitetura, tecnologias, decisões, problemas, próximas etapas; busca unificada; pesquisas com fontes, data, confiabilidade e quarentena.
- **Aprovações**: ações destrutivas aguardando confirmação (cada aprovação vale uma vez, para a ação exata).
- **Configurações**: agentes (provedor, modelo, prioridade, permissões, limites), coordenação e cadeias de fallback, preferências por tipo, limites anti-loop, circuit breaker, orçamento global, provedores (nome da variável de credencial) e preços por modelo.
- **Auditoria**: histórico imutável.

## 7. Adicionar um provedor/modelo

1. Implemente `ProviderAdapter` (`server/src/providers/types.ts`): `run`, `checkHealth`, `capabilities`.
2. Registre em `ProviderRegistry` e acrescente o `kind` ao tipo `ProviderKind` e ao `CHECK` da tabela `providers` (nova migração).
3. Cadastre o provedor (seed ou SQL) com `credential_ref` = nome da variável de ambiente; ligue um agente existente a ele em **Configurações**, ou crie um novo agente.

Roteador, fallback, memória, conversas e painel funcionam sem alterações.

## 8. Backup e retenção

Todo o estado está no PostgreSQL (`pg_dump`) e nos workspaces (`AICC_DATA_DIR/workspaces`). Os HOMEs isolados dos agentes (`agent-home/`, `codex-home/`) contêm logins de assinatura: trate-os como segredos.
