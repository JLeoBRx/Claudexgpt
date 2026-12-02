import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import type { App } from '../app.js';
import { AppError } from '../lib/util.js';
import { registerAuth } from './auth.js';
import { registerCoreRoutes } from './routes/core.js';
import { registerExtendedRoutes } from './routes/extended.js';
import type { Runtime } from '../runtime.js';

export async function buildServer(app: App, runtime: Runtime | null = null): Promise<FastifyInstance> {
  const server = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: app.config.isProduction,
  });

  await server.register(cookie);
  await server.register(websocket, { options: { maxPayload: 64 * 1024 } });

  server.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'validation', message: 'Dados inválidos.', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: err.code, message: app.redactor.redactString(err.message) });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'bad_request', message: app.redactor.redactString((err as Error).message) });
    }
    app.logger.error({ err, url: req.url, method: req.method }, 'unhandled API error');
    return reply.code(500).send({ error: 'internal', message: 'Erro interno.' });
  });

  server.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
    );
    return payload;
  });

  registerAuth(server, app);
  registerCoreRoutes(server, app);
  registerExtendedRoutes(server, app, runtime);

  // Real-time events for the admin panel.
  server.get('/ws', { websocket: true }, (socket) => {
    const unsubscribe = app.bus.subscribe((event) => {
      if (socket.readyState !== 1) return;
      socket.send(JSON.stringify(app.redactor.redact({ type: event.type, payload: event.payload, at: event.at })));
    });
    const ping = setInterval(() => {
      if (socket.readyState === 1) socket.ping();
    }, 25_000);
    socket.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
    socket.send(JSON.stringify({ type: 'hello', payload: {}, at: new Date().toISOString() }));
  });

  // Admin panel (built web app), SPA fallback.
  const webDist = resolveWebDist(app);
  if (webDist) {
    await server.register(fastifyStatic, { root: webDist, prefix: '/', wildcard: true, index: ['index.html'] });
    server.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) return reply.code(404).send({ error: 'not_found', message: 'Rota inexistente.' });
      return reply.type('text/html').sendFile('index.html');
    });
  }
  return server;
}

function resolveWebDist(app: App): string | null {
  const candidates = [
    app.config.env.AICC_WEB_DIST,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'dist'),
    path.resolve(process.cwd(), 'web', 'dist'),
    path.resolve(process.cwd(), '..', 'web', 'dist'),
  ].filter((p): p is string => typeof p === 'string');
  for (const c of candidates) if (fs.existsSync(path.join(c, 'index.html'))) return c;
  return null;
}
