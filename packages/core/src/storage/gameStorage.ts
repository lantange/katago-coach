import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SavedGameFileSchema,
  type SavedGameFile,
  type SavedGameMeta
} from '@katago-coach/shared';

function sanitizeGameId(gameId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(gameId)) {
    throw new Error(`Invalid gameId: ${gameId}`);
  }
  return gameId;
}

export class GameStorage {
  readonly gamesDir: string;

  constructor(gamesDir: string) {
    this.gamesDir = gamesDir;
  }

  private getFilePath(gameId: string): string {
    return path.join(this.gamesDir, `${sanitizeGameId(gameId)}.json`);
  }

  async ensureDir(): Promise<void> {
    await mkdir(this.gamesDir, { recursive: true });
  }

  async save(file: SavedGameFile): Promise<SavedGameFile> {
    const parsed = SavedGameFileSchema.parse(file);
    await this.ensureDir();
    const filePath = this.getFilePath(parsed.meta.gameId);
    await writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf8');
    return parsed;
  }

  async load(gameId: string): Promise<SavedGameFile | null> {
    try {
      const raw = await readFile(this.getFilePath(gameId), 'utf8');
      const json: unknown = JSON.parse(raw);
      return SavedGameFileSchema.parse(json);
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'ENOENT'
      ) {
        return null;
      }
      throw err;
    }
  }

  async list(): Promise<SavedGameMeta[]> {
    await this.ensureDir();
    const entries = await readdir(this.gamesDir);
    const metas: SavedGameMeta[] = [];

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const raw = await readFile(path.join(this.gamesDir, entry), 'utf8');
        const parsed = SavedGameFileSchema.parse(JSON.parse(raw));
        metas.push(parsed.meta);
      } catch {
        // Ignore corrupted or unrelated JSON files in gamesDir
      }
    }

    metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return metas;
  }

  async delete(gameId: string): Promise<boolean> {
    try {
      await unlink(this.getFilePath(gameId));
      return true;
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'ENOENT'
      ) {
        return false;
      }
      throw err;
    }
  }
}
