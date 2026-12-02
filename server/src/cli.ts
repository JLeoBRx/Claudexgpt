#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ConfigError, credentialStatus } from './config/env.js';
import { App } from './app.js';
import { buildServer } from './api/server.js';
import { hashPassword } from './security/password.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { createRuntime } from './runtime.js';

function loadDotEnv(): void {
  for (const candidate of [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), '..', '.env')]) {
    if (fs.existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return;
    }
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

const USAGE = `AI Command Center
uso: aicc <comando>
  api            inicia a API REST + WebSocket (e o painel, se compilado)
  worker         inicia o worker da fila persistente
  all            API + worker no mesmo processo
  migrate        aplica migrações pendentes
  seed           insere provedores/agentes/configurações padrão
  doctor         verifica configuração, banco e credenciais (sem exibir valores)
  hash-password  lê uma senha do stdin e imprime o hash para AICC_ADMIN_PASSWORD_HASH
  demo           MODO DEMONSTRAÇÃO: agentes ligados ao provedor SIMULADO (use um banco separado)`;

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'help';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return;
  }
  if (cmd === 'hash-password') {
    const pw = await readStdin();
    console.log(await hashPassword(pw));
    return;
  }
  loadDotEnv();
  const config = loadConfig();

  if (cmd === 'migrate') {
    const pool = createPool(config.env.DATABASE_URL);
    try {
      const applied = await runMigrations(pool);
      console.log(applied.length ? `aplicadas: ${applied.join(', ')}` : 'nenhuma migração pendente');
    } finally {
      await pool.end();
    }
    return;
  }

  const app = await App.create(config, { seed: cmd !== 'doctor' });
  const shutdownHooks: Array<() => Promise<void>> = [];
  const shutdown = async (signal: string) => {
    app.logger.info({ signal }, 'shutting down');
    for (const h of shutdownHooks.reverse()) await h().catch((err) => app.logger.error({ err }, 'shutdown hook failed'));
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  switch (cmd) {
    case 'seed':
      await app.seed();
      console.log('seed concluído');
      await app.close();
      return;
    case 'doctor': {
      const report = {
        database: 'ok',
        workspacesDir: config.workspacesDir,
        credentials: {
          ANTHROPIC_API_KEY: credentialStatus(config, 'ANTHROPIC_API_KEY'),
          OPENAI_API_KEY: credentialStatus(config, 'OPENAI_API_KEY'),
          CODEX_API_KEY: credentialStatus(config, 'CODEX_API_KEY'),
        },
        claudeAuthMode: config.env.CLAUDE_AUTH_MODE,
        codexAuthMode: config.env.CODEX_AUTH_MODE,
        simulatedProviderEnabled: config.env.AICC_ENABLE_SIMULATED_PROVIDER,
      };
      console.log(JSON.stringify(report, null, 2));
      await app.close();
      return;
    }
    case 'api':
    case 'all': {
      await app.bus.startListening();
      const runtime = await createRuntime(app);
      const server = await buildServer(app, runtime);
      await server.listen({ host: config.env.AICC_HOST, port: config.env.AICC_PORT });
      app.logger.info({ host: config.env.AICC_HOST, port: config.env.AICC_PORT }, 'API listening');
      shutdownHooks.push(() => server.close());
      if (cmd === 'all') {
        await runtime.worker.start();
        shutdownHooks.push(() => runtime.worker.stop());
      }
      return;
    }
    case 'demo': {
      const { setupDemo, seedDemoTasks } = await import('./demo.js');
      await app.bus.startListening();
      const { runtime } = await setupDemo(app);
      const server = await buildServer(app, runtime);
      await server.listen({ host: config.env.AICC_HOST, port: config.env.AICC_PORT });
      await runtime.worker.start();
      await seedDemoTasks(app);
      shutdownHooks.push(() => server.close(), () => runtime.worker.stop());
      console.log(`MODO DEMONSTRAÇÃO (provedores SIMULADOS — não são modelos reais) em http://${config.env.AICC_HOST}:${config.env.AICC_PORT}`);
      return;
    }
    case 'worker': {
      await app.bus.startListening();
      const runtime = await createRuntime(app);
      await runtime.worker.start();
      shutdownHooks.push(() => runtime.worker.stop());
      return;
    }
    default:
      console.error(USAGE);
      await app.close();
      process.exit(2);
  }
}


main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
