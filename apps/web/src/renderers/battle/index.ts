import type { BattleRendererFactory } from './BattleRenderer';
import { DomBattleRenderer } from './DomBattleRenderer';

/** Swap this one line to change the battle renderer (e.g. a PixiJS implementation). */
export const createBattleRenderer: BattleRendererFactory = () => new DomBattleRenderer();

export type { BattleRenderer, BattleRendererHost } from './BattleRenderer';
