import type { Queryable } from '../db/pool.js';
import { AgentRepository, ProviderRepository } from './agents.js';
import { ConversationRepository, MemoryRepository, ProjectRepository, ResearchRepository } from './knowledge.js';
import {
  ApprovalRepository,
  ArtifactRepository,
  AuditRepository,
  CheckpointRepository,
  SessionRepository,
  SettingsRepository,
} from './operations.js';
import { TaskRepository } from './tasks.js';

/** All repositories bound to one connection (pool or transaction client). */
export class Repositories {
  readonly tasks: TaskRepository;
  readonly agents: AgentRepository;
  readonly providers: ProviderRepository;
  readonly projects: ProjectRepository;
  readonly memory: MemoryRepository;
  readonly conversations: ConversationRepository;
  readonly research: ResearchRepository;
  readonly checkpoints: CheckpointRepository;
  readonly approvals: ApprovalRepository;
  readonly audit: AuditRepository;
  readonly artifacts: ArtifactRepository;
  readonly settings: SettingsRepository;
  readonly sessions: SessionRepository;

  constructor(readonly db: Queryable) {
    this.tasks = new TaskRepository(db);
    this.agents = new AgentRepository(db);
    this.providers = new ProviderRepository(db);
    this.projects = new ProjectRepository(db);
    this.memory = new MemoryRepository(db);
    this.conversations = new ConversationRepository(db);
    this.research = new ResearchRepository(db);
    this.checkpoints = new CheckpointRepository(db);
    this.approvals = new ApprovalRepository(db);
    this.audit = new AuditRepository(db);
    this.artifacts = new ArtifactRepository(db);
    this.settings = new SettingsRepository(db);
    this.sessions = new SessionRepository(db);
  }

  withTx(client: Queryable): Repositories {
    return new Repositories(client);
  }
}

export * from './records.js';
