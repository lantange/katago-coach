import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadCoachConfig } from './coachConfig.js';

describe('loadCoachConfig (file-based apiKey & optional proxy)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-cfg-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('defaults to gemini-3.8-flash and no proxy when config file is missing', async () => {
    const cfg = await loadCoachConfig(path.join(tempDir, 'nonexistent.json'));
    expect(cfg.llm.model).toBe('gemini-3.8-flash');
    expect(cfg.llm.apiKey).toBeUndefined();
    expect(cfg.llm.proxy).toBeUndefined();
    expect(cfg.katago.mode).toBe('mock');
  });

  it('treats missing, empty, or whitespace-only proxy as undefined (no proxy)', async () => {
    const fileEmpty = path.join(tempDir, 'empty_proxy.json');
    await writeFile(
      fileEmpty,
      JSON.stringify({ llm: { apiKey: 'test-key-123', proxy: '   ' } }),
      'utf8'
    );
    const cfg1 = await loadCoachConfig(fileEmpty);
    expect(cfg1.llm.apiKey).toBe('test-key-123');
    expect(cfg1.llm.proxy).toBeUndefined();
    expect(cfg1.llm.model).toBe('gemini-3.8-flash');

    const fileOmitted = path.join(tempDir, 'no_proxy.json');
    await writeFile(
      fileOmitted,
      JSON.stringify({ llm: { apiKey: 'test-key-456' } }),
      'utf8'
    );
    const cfg2 = await loadCoachConfig(fileOmitted);
    expect(cfg2.llm.apiKey).toBe('test-key-456');
    expect(cfg2.llm.proxy).toBeUndefined();
  });

  it('loads explicit proxy URL when configured', async () => {
    const fileWithProxy = path.join(tempDir, 'with_proxy.json');
    await writeFile(
      fileWithProxy,
      JSON.stringify({
        llm: {
          apiKey: 'secret-key',
          model: 'gemini-3.8-flash',
          proxy: 'http://127.0.0.1:7890'
        }
      }),
      'utf8'
    );
    const cfg = await loadCoachConfig(fileWithProxy);
    expect(cfg.llm.apiKey).toBe('secret-key');
    expect(cfg.llm.proxy).toBe('http://127.0.0.1:7890');
  });
});
