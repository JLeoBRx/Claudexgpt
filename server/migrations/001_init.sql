-- AI Command Center — initial schema (Phase 2). See docs/03-arquitetura.md §3.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------
-- Providers & agents
-- ---------------------------------------------------------------------------
CREATE TABLE providers (
  id                    text PRIMARY KEY,
  kind                  text NOT NULL CHECK (kind IN ('claude_code','openai_api','codex_cli','simulated')),
  display_name          text NOT NULL,
  enabled               boolean NOT NULL DEFAULT true,
  is_simulated          boolean NOT NULL DEFAULT false,
  config                jsonb NOT NULL DEFAULT '{}'::jsonb,   -- non-secret settings only
  credential_ref        text,                                 -- NAME of the env var holding the secret (never the value)
  health_state          text NOT NULL DEFAULT 'unknown',
  health_reason         text,
  available_at          timestamptz,                          -- cooldown end (rate/usage limit, circuit open)
  consecutive_failures  integer NOT NULL DEFAULT 0,
  last_success_at       timestamptz,
  last_error_at         timestamptz,
  last_error_category   text,
  auth_status           text NOT NULL DEFAULT 'unknown',
  auth_detail           text,
  last_health_check_at  timestamptz,
  limits                jsonb NOT NULL DEFAULT '{}'::jsonb,   -- last limits reported by the provider
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agents (
  id              text PRIMARY KEY,
  name            text NOT NULL,
  role            text NOT NULL,
  description     text NOT NULL DEFAULT '',
  provider_id     text NOT NULL REFERENCES providers(id),
  model           text,
  enabled         boolean NOT NULL DEFAULT true,
  affinity        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- { task_type: 0..1 }
  priority        integer NOT NULL DEFAULT 50 CHECK (priority BETWEEN 0 AND 100),
  type_priorities jsonb NOT NULL DEFAULT '{}'::jsonb,   -- manual override { task_type: 0..100 }
  permissions     jsonb NOT NULL DEFAULT '{}'::jsonb,
  limits          jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_tier       integer NOT NULL DEFAULT 3 CHECK (cost_tier BETWEEN 1 AND 5),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Projects & shared memory
-- ---------------------------------------------------------------------------
CREATE TABLE projects (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                     text NOT NULL,
  slug                     text NOT NULL UNIQUE,
  description              text NOT NULL DEFAULT '',
  status                   text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  coordinator_agent_id     text REFERENCES agents(id),
  preferred_coordinator_id text REFERENCES agents(id),
  workspace_path           text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memory_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid REFERENCES projects(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('objective','architecture','technology','decision','issue','next_step','note','summary')),
  title           text NOT NULL,
  content         text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'active',      -- active | resolved | superseded | done
  tags            text[] NOT NULL DEFAULT '{}',
  importance      integer NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  source_agent_id text,
  task_id         uuid,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  search          tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(content,''))) STORED
);
CREATE INDEX memory_entries_project_kind_idx ON memory_entries (project_id, kind);
CREATE INDEX memory_entries_search_idx ON memory_entries USING gin (search);

-- ---------------------------------------------------------------------------
-- Conversations & messages
-- ---------------------------------------------------------------------------
CREATE TABLE conversations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid REFERENCES projects(id) ON DELETE CASCADE,
  root_task_id  uuid,
  topic         text NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  max_messages  integer NOT NULL DEFAULT 30,
  message_count integer NOT NULL DEFAULT 0,
  max_cost_usd  numeric(12,4),
  cost_usd      numeric(12,4) NOT NULL DEFAULT 0,
  closed_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Tasks (the persistent queue — ADR-0002)
-- ---------------------------------------------------------------------------
CREATE TABLE tasks (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid REFERENCES projects(id) ON DELETE CASCADE,
  parent_id           uuid REFERENCES tasks(id) ON DELETE CASCADE,
  root_id             uuid,
  conversation_id     uuid REFERENCES conversations(id) ON DELETE SET NULL,
  title               text NOT NULL,
  description         text NOT NULL,
  type                text NOT NULL,
  kind                text NOT NULL DEFAULT 'work' CHECK (kind IN ('work','reply','review','plan','fix')),
  status              text NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('pending','queued','running','waiting','waiting_approval','interrupted','paused','completed','failed','cancelled')),
  priority            integer NOT NULL DEFAULT 50,
  origin              text NOT NULL DEFAULT 'user' CHECK (origin IN ('user','agent','system')),
  origin_agent_id     text,
  origin_message_id   uuid,
  preferred_agent_id  text REFERENCES agents(id),
  assigned_agent_id   text REFERENCES agents(id),
  excluded_agents     text[] NOT NULL DEFAULT '{}',
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  requires_review     boolean NOT NULL DEFAULT false,
  review_of_task_id   uuid REFERENCES tasks(id) ON DELETE SET NULL,
  review_cycle        integer NOT NULL DEFAULT 0,
  decompose           boolean NOT NULL DEFAULT false,
  depth               integer NOT NULL DEFAULT 0,
  attempts            integer NOT NULL DEFAULT 0,
  iteration           integer NOT NULL DEFAULT 0,
  max_attempts        integer NOT NULL DEFAULT 6,
  max_iterations      integer NOT NULL DEFAULT 8,
  max_cost_usd        numeric(12,4),
  cost_usd            numeric(12,4) NOT NULL DEFAULT 0,
  available_at        timestamptz NOT NULL DEFAULT now(),
  lease_owner         text,
  lease_expires_at    timestamptz,
  waiting_on          jsonb NOT NULL DEFAULT '[]'::jsonb,
  provider_session    jsonb,
  result              text,
  result_data         jsonb,
  error_category      text,
  error_message       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  completed_at        timestamptz
);
CREATE INDEX tasks_queue_idx ON tasks (priority DESC, available_at, created_at) WHERE status = 'queued';
CREATE INDEX tasks_status_idx ON tasks (status, updated_at DESC);
CREATE INDEX tasks_parent_idx ON tasks (parent_id);
CREATE INDEX tasks_root_idx ON tasks (root_id);
CREATE INDEX tasks_project_idx ON tasks (project_id, created_at DESC);
CREATE INDEX tasks_lease_idx ON tasks (lease_expires_at) WHERE status = 'running';

ALTER TABLE conversations ADD CONSTRAINT conversations_root_task_fk FOREIGN KEY (root_task_id) REFERENCES tasks(id) ON DELETE SET NULL;

CREATE TABLE task_dependencies (
  task_id    uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on),
  CHECK (task_id <> depends_on)
);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  task_id         uuid REFERENCES tasks(id) ON DELETE SET NULL,
  from_agent_id   text NOT NULL,   -- agent id, 'user' or 'orchestrator'
  to_agent_id     text,            -- null = broadcast to the conversation
  kind            text NOT NULL,
  content         text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  in_reply_to     uuid REFERENCES messages(id) ON DELETE SET NULL,
  expects_reply   boolean NOT NULL DEFAULT false,
  reply_task_id   uuid REFERENCES tasks(id) ON DELETE SET NULL,
  is_simulated    boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  search          tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content,''))) STORED
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_task_idx ON messages (task_id);
CREATE INDEX messages_search_idx ON messages USING gin (search);

CREATE TABLE task_attempts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id             uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no          integer NOT NULL,
  agent_id            text NOT NULL,
  provider_id         text NOT NULL,
  model               text,
  worker_id           text,
  status              text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','interrupted')),
  outcome             text,             -- completed | in_progress | needs_input | blocked | failed (agent-reported)
  error_category      text,
  error_message       text,
  retryable           boolean,
  started_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  duration_ms         integer,
  input_tokens        integer NOT NULL DEFAULT 0,
  output_tokens       integer NOT NULL DEFAULT 0,
  cost_usd            numeric(12,6) NOT NULL DEFAULT 0,
  cost_source         text NOT NULL DEFAULT 'unknown',
  provider_session_id text,
  is_simulated        boolean NOT NULL DEFAULT false,
  routing             jsonb
);
CREATE INDEX task_attempts_task_idx ON task_attempts (task_id, attempt_no);
CREATE INDEX task_attempts_agent_idx ON task_attempts (agent_id, started_at DESC);

CREATE TABLE task_events (
  id         bigserial PRIMARY KEY,
  task_id    uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_id uuid REFERENCES task_attempts(id) ON DELETE CASCADE,
  agent_id   text,
  type       text NOT NULL,
  summary    text NOT NULL DEFAULT '',
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_events_task_idx ON task_events (task_id, id);

CREATE TABLE checkpoints (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id            uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  seq                integer NOT NULL,
  agent_id           text,
  attempt_id         uuid REFERENCES task_attempts(id) ON DELETE SET NULL,
  reason             text NOT NULL CHECK (reason IN ('progress','turn_end','interruption','handoff','completion','shutdown','manual','recovery')),
  summary            text NOT NULL DEFAULT '',
  completed_steps    jsonb NOT NULL DEFAULT '[]'::jsonb,
  remaining_steps    jsonb NOT NULL DEFAULT '[]'::jsonb,
  todo               jsonb NOT NULL DEFAULT '[]'::jsonb,
  files_changed      jsonb NOT NULL DEFAULT '[]'::jsonb,
  workspace_manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider_session   jsonb,
  partial_output     text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, seq)
);

CREATE TABLE handoffs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_agent_id   text,
  to_agent_id     text,
  reason_category text NOT NULL,
  reason          text NOT NULL DEFAULT '',
  checkpoint_id   uuid REFERENCES checkpoints(id) ON DELETE SET NULL,
  context_summary text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz
);
CREATE INDEX handoffs_task_idx ON handoffs (task_id, created_at);

CREATE TABLE routing_decisions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no      integer NOT NULL,
  chosen_agent_id text,
  candidates      jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason          text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Research (shared, cached, sourced)
-- ---------------------------------------------------------------------------
CREATE TABLE research_entries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid REFERENCES projects(id) ON DELETE CASCADE,
  question            text NOT NULL,
  normalized_question text NOT NULL,
  result              text NOT NULL,
  summary             text NOT NULL DEFAULT '',
  sources             jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{url,title,accessed_at,domain}]
  retrieved_at        timestamptz NOT NULL DEFAULT now(),   -- data da consulta
  reliability         numeric(3,2) NOT NULL DEFAULT 0.5 CHECK (reliability BETWEEN 0 AND 1),
  reliability_notes   text NOT NULL DEFAULT '',
  agent_id            text,
  task_id             uuid REFERENCES tasks(id) ON DELETE SET NULL,
  search_provider     text NOT NULL DEFAULT 'agent',
  tags                text[] NOT NULL DEFAULT '{}',
  expires_at          timestamptz,
  status              text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','stale','disputed','quarantined')),
  flags               jsonb NOT NULL DEFAULT '[]'::jsonb,
  hit_count           integer NOT NULL DEFAULT 0,
  is_simulated        boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  search              tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(question,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(result,''))) STORED
);
CREATE INDEX research_question_trgm_idx ON research_entries USING gin (normalized_question gin_trgm_ops);
CREATE INDEX research_search_idx ON research_entries USING gin (search);

-- ---------------------------------------------------------------------------
-- Shared files
-- ---------------------------------------------------------------------------
CREATE TABLE artifacts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path                text NOT NULL,
  version             integer NOT NULL DEFAULT 1,
  sha256              text NOT NULL,
  size_bytes          bigint NOT NULL,
  created_by_agent_id text,
  task_id             uuid REFERENCES tasks(id) ON DELETE SET NULL,
  description         text NOT NULL DEFAULT '',
  deleted             boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, path, version)
);

-- ---------------------------------------------------------------------------
-- Security: approvals, audit
-- ---------------------------------------------------------------------------
CREATE TABLE approvals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     uuid REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id    text,
  action_type text NOT NULL,
  action_key  text NOT NULL,          -- hash of the exact action (one-time grant binds to it)
  summary     text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  risk        text NOT NULL DEFAULT 'high',
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','consumed')),
  reason      text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  decided_by  text,
  consumed_at timestamptz
);
CREATE INDEX approvals_status_idx ON approvals (status, requested_at DESC);
CREATE INDEX approvals_key_idx ON approvals (action_key, status);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor_type  text NOT NULL CHECK (actor_type IN ('user','agent','system')),
  actor_id    text NOT NULL,
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- ---------------------------------------------------------------------------
-- Provider telemetry & usage
-- ---------------------------------------------------------------------------
CREATE TABLE provider_errors (
  id             bigserial PRIMARY KEY,
  provider_id    text NOT NULL,
  agent_id       text,
  task_id        uuid REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id     uuid REFERENCES task_attempts(id) ON DELETE SET NULL,
  category       text NOT NULL,
  message        text NOT NULL,
  http_status    integer,
  code           text,
  retry_after_ms integer,
  resets_at      timestamptz,
  is_simulated   boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_errors_provider_idx ON provider_errors (provider_id, created_at DESC);

CREATE TABLE provider_limit_snapshots (
  id          bigserial PRIMARY KEY,
  provider_id text NOT NULL,
  source      text NOT NULL,
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_limit_snapshots_idx ON provider_limit_snapshots (provider_id, created_at DESC);

CREATE TABLE usage_records (
  id                  bigserial PRIMARY KEY,
  provider_id         text NOT NULL,
  agent_id            text,
  task_id             uuid REFERENCES tasks(id) ON DELETE SET NULL,
  attempt_id          uuid REFERENCES task_attempts(id) ON DELETE SET NULL,
  model               text,
  input_tokens        integer NOT NULL DEFAULT 0,
  output_tokens       integer NOT NULL DEFAULT 0,
  cached_input_tokens integer NOT NULL DEFAULT 0,
  cost_usd            numeric(12,6) NOT NULL DEFAULT 0,
  cost_source         text NOT NULL DEFAULT 'unknown',
  is_simulated        boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_records_provider_idx ON usage_records (provider_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Settings & admin sessions
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE TABLE admin_sessions (
  token_hash   text PRIMARY KEY,
  username     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ip           text,
  user_agent   text
);
