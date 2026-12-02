# Segurança

## Controles implementados

| Requisito | Implementação | Verificação |
|---|---|---|
| Gerenciamento seguro de credenciais / `.env` | Segredos só em variáveis de ambiente; o banco guarda o **nome** da variável (`credential_ref`); a API recusa valores de chave e mostra apenas "configurada/ausente/inválida" | `integration/api.test.ts` |
| Nunca expor chaves | Redator em duas camadas (valores exatos carregados + padrões `sk-…`, `sk-ant-…`, `Bearer`, `api_key=`, senhas em URLs, chaves privadas) aplicado a logs **e** a tudo que é persistido (eventos, erros, mensagens) | `unit/redact.test.ts`, cenários (`sk-stolen` nunca persiste) |
| Logs sem segredos | `pino` com `redact` por caminho + hook que redige toda linha | idem |
| Permissões individuais por agente | Perfil: leitura/escrita de arquivos, shell (`none`/`restricted`/`standard`), rede, pesquisa web, delegar, mensagens, tipos de tarefa, limites | `scenarios/review-permissions.test.ts` |
| Controle de acesso aos arquivos | `PathGuard`: realpath, bloqueio de `..`, caminhos absolutos e fuga por symlink; credenciais (`.env*`, chaves, `.npmrc`, `auth.json`…) bloqueadas até para leitura; `.git`, `.claude`, `.codex` somente leitura | `unit/guards.test.ts` |
| Confirmação humana para ações destrutivas | `CommandGuard` → `require_approval` (apagar arquivos, `git reset --hard`, push, publicação, `DROP TABLE`…); aprovação de **uso único** vinculada à ação exata; reaproveita pedido pendente idêntico | cenário de aprovação completo |
| Proibição de comandos administrativos | `sudo`, administração de serviços/rede/discos/contas, `curl | sh`, `rm -rf /`, `chmod 777`, reverse shells, despejo de variáveis de ambiente → sempre negados | `unit/guards.test.ts` |
| Proteção contra comandos vindos de pesquisas externas | Sanitização (caracteres invisíveis, padrões de injeção), delimitadores `<dados_externos>` que o conteúdo não consegue fechar, regra no prompt de sistema, quarentena de achados sinalizados (não servidos do cache), política de comandos independente do modelo | `unit/orchestration.test.ts`, cenário de quarentena |
| Isolamento das execuções | Workspace por projeto; HOME isolado por agente; ambiente mínimo nos processos filhos (sem `DATABASE_URL` nem chaves de outros provedores); Codex `read-only`/`workspace-write` sem rede e `shell_environment_policy=core`; Claude com `settingSources: []`, hook `PreToolUse` e nunca `bypassPermissions`; lock de escrita por workspace; Docker não-root, `cap_drop: ALL`, `no-new-privileges` | `contract/*.test.ts` |
| Histórico de alterações | `audit_log` append-only (trigger bloqueia UPDATE/DELETE/TRUNCATE); artefatos versionados com hash e autor; manifestos de workspace nos checkpoints | `integration/db-queue.test.ts` |
| SSRF | `WebFetch` só para http(s) públicos (bloqueia loopback, redes privadas, link-local, metadados de nuvem) | `unit/orchestration.test.ts` |
| Painel | Sessões com token aleatório (hash no banco), cookie `HttpOnly`/`SameSite=Strict`/`Secure`, CSRF por cabeçalho, limite de tentativas de login, CSP restritiva, `X-Frame-Options: DENY` | `integration/api.test.ts` |

## Limitações conhecidas (riscos residuais)

1. **O `CommandGuard` é uma barreira por padrões, não uma sandbox de SO.** Comandos ofuscados podem escapar da análise textual. Mitigações: execute o worker em contêiner (não-root, sem capabilities) e mantenha as permissões de shell no mínimo necessário. Evolução sugerida: habilitar a sandbox nativa do Claude Code (`Options.sandbox`) e executar tarefas de escrita em contêineres efêmeros por tarefa.
2. **A redação cobre segredos conhecidos e padrões comuns.** Um segredo em formato desconhecido impresso por um agente pode ser persistido em eventos. Não coloque segredos dentro dos workspaces.
3. **Limitação de login é por processo da API** (adequada para uma instância).
4. **Uso de assinaturas** (Claude Max, ChatGPT no Codex) está sujeito aos termos de cada provedor; o modo recomendado para automação é chave de API.
5. **Sandbox do Codex dentro de contêineres** depende de recursos do kernel (Landlock/seccomp); valide no seu host.
6. **Prompt injection não é 100% detectável.** A defesa real é que conteúdo externo nunca dispara ações por si: comandos continuam sob a política e ações destrutivas sob aprovação humana.
