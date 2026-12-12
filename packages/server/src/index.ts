import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCoachConfig, resolveConfigPaths } from '@katago-coach/core';
import { createServer } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, '../../..');
const configPath =
  process.env.COACH_CONFIG_PATH ??
  path.resolve(workspaceRoot, 'config/coach.config.json');

const rawConfig = await loadCoachConfig(configPath);
const config = resolveConfigPaths(rawConfig, workspaceRoot);

const port = Number(process.env.PORT ?? config.server.port);
const host = process.env.HOST ?? config.server.host;

const { app } = await createServer({ config });

try {
  await app.listen({ port, host });
  const keyStatus = config.llm.apiKey ? 'configured' : 'NOT configured';
  const proxyStatus = config.llm.proxy ? config.llm.proxy : 'direct (no proxy)';
  console.log(`KataGo-Coach server listening on http://${host}:${port}`);
  console.log(`  Config: ${configPath}`);
  console.log(`  KataGo: ${config.katago.mode} (fixtures: ${config.katago.fixturesDir})`);
  console.log(`  Gemini: ${config.llm.model} (key: ${keyStatus}, proxy: ${proxyStatus})`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
