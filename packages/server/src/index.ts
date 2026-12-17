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

const { app } = await createServer({ config, configPath, workspaceRoot });

const shutdown = async () => {
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
};
process.once('SIGINT', () => {
  void shutdown();
});
process.once('SIGTERM', () => {
  void shutdown();
});

try {
  await app.listen({ port, host });
  const keyStatus = config.llm.apiKey ? 'configured' : 'NOT configured';
  const proxyStatus = config.llm.proxy ? config.llm.proxy : 'direct (no proxy)';
  console.log(`KataGo-Coach server listening on http://${host}:${port}`);
  console.log(`  Config: ${configPath}`);
  if (config.katago.mode === 'real') {
    const humanSuffix = config.katago.humanModelPath
      ? `, humanModel: ${config.katago.humanModelPath}`
      : '';
    console.log(
      `  KataGo: real (bin: ${config.katago.binaryPath}, model: ${config.katago.mainModelPath}${humanSuffix}, cfg: ${config.katago.configPath})`
    );
  } else if (config.katago.mode === 'colab') {
    console.log(`  KataGo: colab (url: ${config.katago.remoteUrl})`);
  } else {
    console.log(`  KataGo: mock (fixtures: ${config.katago.fixturesDir})`);
  }
  console.log(`  Gemini: ${config.llm.model} (key: ${keyStatus}, proxy: ${proxyStatus})`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
