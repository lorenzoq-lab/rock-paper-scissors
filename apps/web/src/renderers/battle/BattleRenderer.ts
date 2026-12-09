/**
 * The contract every battle renderer implements (context.md §7).
 *
 * A renderer only DRAWS: it receives a `MatchView` (plain data, recomputed every frame
 * against server time) and presentation cues (for animations). It reports player input
 * back through `host`. It never touches the socket, the stores, or the game rules.
 *
 * Today: DomBattleRenderer (plain DOM + CSS). Later: a PixiJS/canvas renderer implementing
 * this same interface — nothing else in the app changes.
 */
import type { MatchCues, MatchView } from '@jnp/client-core';
import type { Card } from '@jnp/shared';

export interface BattleRendererHost {
  pick(card: Card): void;
  /** Leave the result screen. */
  dismiss(): void;
}

export interface BattleRenderer {
  mount(container: HTMLElement, host: BattleRendererHost): void;
  /** Called every animation frame with the current view. Must be cheap when nothing changed. */
  update(view: MatchView): void;
  /** Fire-and-forget animation hints. State never depends on these. */
  playCue<K extends keyof MatchCues>(cue: K, payload: MatchCues[K]): void;
  unmount(): void;
}

export type BattleRendererFactory = () => BattleRenderer;
