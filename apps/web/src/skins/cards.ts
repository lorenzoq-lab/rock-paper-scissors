/** Card skin registry. Replace glyphs with art/sprites in the visual overhaul. */
import type { Card } from '@rps/shared';

export interface CardSkin {
  label: string;
  glyph: string;
}

export const CARD_SKINS: Record<Card, CardSkin> = {
  rock: { label: 'Rock', glyph: '✊' },
  paper: { label: 'Paper', glyph: '✋' },
  scissors: { label: 'Scissors', glyph: '✌️' },
};

export const CARD_BACK_GLYPH = '🂠';
