import type { App } from '../app.js';
import type { ProviderKind } from '../domain/types.js';
import type { Provider } from '../repositories/index.js';
import { ClaudeCodeAdapter } from './claude-code/adapter.js';
import { CodexAdapter } from './codex/adapter.js';
import { OpenAIAdapter } from './openai/adapter.js';
import { SimulatedAdapter } from './simulated/adapter.js';
import type { ProviderAdapter } from './types.js';

/** Maps provider records to adapters. Adding a provider = registering one more adapter (ADR-0001 §13). */
export class ProviderRegistry {
  private readonly adapters = new Map<ProviderKind, ProviderAdapter>();
  readonly simulated: SimulatedAdapter | null;

  constructor(app: App, overrides: Partial<Record<ProviderKind, ProviderAdapter>> = {}) {
    const deps = { config: app.config, logger: app.logger, redactor: app.redactor };
    this.adapters.set('claude_code', overrides.claude_code ?? new ClaudeCodeAdapter(deps));
    this.adapters.set('openai_api', overrides.openai_api ?? new OpenAIAdapter(deps));
    this.adapters.set('codex_cli', overrides.codex_cli ?? new CodexAdapter(deps));
    if (app.config.env.AICC_ENABLE_SIMULATED_PROVIDER) {
      const sim = (overrides.simulated as SimulatedAdapter | undefined) ?? new SimulatedAdapter();
      this.adapters.set('simulated', sim);
      this.simulated = sim;
    } else {
      this.simulated = null;
    }
  }

  get(provider: Provider): ProviderAdapter {
    const adapter = this.adapters.get(provider.kind);
    if (!adapter) throw new Error(`no adapter for provider kind ${provider.kind} (simulated providers are disabled unless AICC_ENABLE_SIMULATED_PROVIDER=true)`);
    return adapter;
  }

  has(kind: ProviderKind): boolean {
    return this.adapters.has(kind);
  }
}
