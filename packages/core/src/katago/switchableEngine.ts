import type { KataGoAnalysisRequest } from '@katago-coach/shared';
import type { KataGoAnalyzeResult, KataGoEngine } from './types.js';

/**
 * Hot-swappable KataGoEngine proxy so GameSessionManager and CoachAgent can
 * switch between mock, local real, and remote Colab engines without restarting.
 */
export class SwitchableKataGoEngine implements KataGoEngine {
  private current: KataGoEngine;

  constructor(initial: KataGoEngine) {
    this.current = initial;
  }

  getEngine(): KataGoEngine {
    return this.current;
  }

  async swap(next: KataGoEngine): Promise<void> {
    const prev = this.current;
    this.current = next;
    if (prev !== next) {
      await prev.close().catch(() => {
        // Ignore cleanup errors on superseded engine
      });
    }
  }

  analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult> {
    return this.current.analyze(request);
  }

  close(): Promise<void> {
    return this.current.close();
  }
}
