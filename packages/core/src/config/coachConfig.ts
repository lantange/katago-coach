import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const OptionalTrimmedString = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

export const CoachConfigSchema = z.object({
  katago: z
    .object({
      mode: z.enum(['mock', 'real', 'colab']).default('mock'),
      fixturesDir: z.string().default('./fixtures/katago'),
      binaryPath: z.string().default('katago'),
      mainModelPath: z.string().default(''),
      humanModelPath: z.string().default(''),
      configPath: z.string().default('./config/analysis.cfg'),
      remoteUrl: z.string().default('')
    })
    .default({}),
  llm: z
    .object({
      provider: z.literal('gemini').default('gemini'),
      model: z.string().min(1).default('gemini-3.8-flash'),
      apiKey: OptionalTrimmedString,
      proxy: OptionalTrimmedString
    })
    .default({}),
  storage: z
    .object({
      gamesDir: z.string().default('./data/games'),
      patternsDir: z.string().default('./data/patterns')
    })
    .default({}),
  server: z
    .object({
      port: z.number().int().min(1).max(65535).default(3001),
      host: z.string().default('127.0.0.1')
    })
    .default({})
});

export type CoachConfig = z.infer<typeof CoachConfigSchema>;

/**
 * Load coach.config.json from disk.
 * - Reads `llm.apiKey` and `llm.proxy` strictly from the config file.
 * - If `llm.proxy` is missing or empty/whitespace, resolves to `undefined` (direct connection, no proxy).
 * - If the file does not exist, falls back to safe defaults (mock KataGo, gemini-3.8-flash, no apiKey/proxy).
 */
export async function loadCoachConfig(configPath: string): Promise<CoachConfig> {
  try {
    const raw = await readFile(configPath, 'utf8');
    const json: unknown = JSON.parse(raw);
    return CoachConfigSchema.parse(json);
  } catch (err: unknown) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'ENOENT'
    ) {
      return CoachConfigSchema.parse({});
    }
    throw err;
  }
}

export function resolveConfigPaths(config: CoachConfig, workspaceRoot: string): CoachConfig {
  const resolveIfRelative = (p: string) =>
    p && !path.isAbsolute(p) ? path.resolve(workspaceRoot, p) : p;

  return {
    ...config,
    katago: {
      ...config.katago,
      fixturesDir: resolveIfRelative(config.katago.fixturesDir),
      mainModelPath: resolveIfRelative(config.katago.mainModelPath),
      humanModelPath: resolveIfRelative(config.katago.humanModelPath),
      configPath: resolveIfRelative(config.katago.configPath)
    },
    storage: {
      ...config.storage,
      gamesDir: resolveIfRelative(config.storage.gamesDir),
      patternsDir: resolveIfRelative(config.storage.patternsDir)
    }
  };
}
