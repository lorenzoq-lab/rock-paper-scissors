/**
 * Prototype battle renderer: plain DOM + CSS (styles in theme/battle.css).
 * Builds its elements once on mount, then patches only what changed on each update.
 */
import { formatCents, type MatchCues, type MatchView } from '@rps/client-core';
import { CARDS, type Card } from '@rps/shared';
import { createAvatarSvg } from '../../skins/avatar-shapes';
import { CARD_BACK_GLYPH, CARD_SKINS } from '../../skins/cards';
import type { BattleRenderer, BattleRendererHost } from './BattleRenderer';

type Slot = { root: HTMLElement; glyph: HTMLElement; label: HTMLElement; badge: HTMLElement };

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

export class DomBattleRenderer implements BattleRenderer {
  private root: HTMLElement | null = null;
  private host: BattleRendererHost | null = null;
  private refs!: {
    oppName: HTMLElement;
    oppAvatar: HTMLElement;
    oppHearts: HTMLElement;
    myHearts: HTMLElement;
    round: HTMLElement;
    status: HTMLElement;
    timer: HTMLElement;
    timerBar: HTMLElement;
    pot: HTMLElement;
    oppSlot: Slot;
    mySlot: Slot;
    buttons: Map<Card, HTMLButtonElement>;
    result: HTMLElement;
    resultTitle: HTMLElement;
    resultDetail: HTMLElement;
  };
  /** Last rendered values, so update() only touches the DOM when something changed. */
  private last = new Map<string, string>();
  private avatarKey = '';
  private timeouts = new Set<ReturnType<typeof setTimeout>>();

  mount(container: HTMLElement, host: BattleRendererHost): void {
    this.host = host;
    const root = el('section', 'battle', { 'data-testid': 'battle' });

    const header = el('header', 'battle__header');
    const opp = el('div', 'battle__player');
    const oppAvatar = el('span', 'battle__avatar');
    const oppName = el('strong', 'battle__name', { 'data-testid': 'opp-name' });
    const oppHearts = el('span', 'battle__hearts', { 'data-testid': 'opp-hearts' });
    opp.append(oppAvatar, oppName, oppHearts);
    const pot = el('span', 'battle__pot', { 'data-testid': 'pot' });
    header.append(opp, pot);

    const status = el('div', 'battle__status');
    const round = el('span', 'battle__round', { 'data-testid': 'round' });
    const statusText = el('span', 'battle__status-text', {
      'data-testid': 'status',
      'aria-live': 'polite',
    });
    const timer = el('span', 'battle__timer', { 'data-testid': 'timer' });
    status.append(round, statusText, timer);
    const timerTrack = el('div', 'battle__timerbar');
    const timerBar = el('div', 'battle__timerbar-fill');
    timerTrack.append(timerBar);

    const arena = el('div', 'battle__arena');
    const oppSlot = this.slot('opp-card');
    const vs = el('span', 'battle__vs');
    vs.textContent = 'vs';
    const mySlot = this.slot('my-card');
    arena.append(oppSlot.root, vs, mySlot.root);

    const me = el('div', 'battle__me');
    const myHearts = el('span', 'battle__hearts', { 'data-testid': 'my-hearts' });
    me.append(myHearts);

    const hand = el('div', 'battle__hand', { role: 'group', 'aria-label': 'Your cards' });
    const buttons = new Map<Card, HTMLButtonElement>();
    for (const card of CARDS) {
      const b = el('button', 'battle__card-btn', { type: 'button', 'data-testid': `pick-${card}` });
      b.innerHTML = '';
      const g = el('span', 'battle__card-glyph');
      g.textContent = CARD_SKINS[card].glyph;
      const l = el('span', 'battle__card-label');
      l.textContent = CARD_SKINS[card].label;
      b.append(g, l);
      b.addEventListener('click', () => this.host?.pick(card));
      buttons.set(card, b);
      hand.append(b);
    }

    const result = el('div', 'battle__result', { 'data-testid': 'result', hidden: '' });
    const resultTitle = el('h2', 'battle__result-title', { 'data-testid': 'result-title' });
    const resultDetail = el('p', 'battle__result-detail', { 'data-testid': 'result-detail' });
    const back = el('button', 'button button--primary', { type: 'button', 'data-testid': 'back' });
    back.textContent = 'Back to lobby';
    back.addEventListener('click', () => this.host?.dismiss());
    result.append(resultTitle, resultDetail, back);

    root.append(header, status, timerTrack, arena, me, hand, result);
    container.append(root);
    this.root = root;
    this.refs = {
      oppName,
      oppAvatar,
      oppHearts,
      myHearts,
      round,
      status: statusText,
      timer,
      timerBar,
      pot,
      oppSlot,
      mySlot,
      buttons,
      result,
      resultTitle,
      resultDetail,
    };
  }

  update(view: MatchView): void {
    const r = this.refs;
    const avatarKey = `${view.opponent.id}:${view.opponent.avatar}`;
    if (avatarKey !== this.avatarKey) {
      this.avatarKey = avatarKey;
      r.oppAvatar.replaceChildren(createAvatarSvg(view.opponent.avatar, 32));
    }
    this.text('oppName', r.oppName, view.opponent.username);
    this.text('pot', r.pot, `Pot ${formatCents(view.potCents)}`);
    this.text('oppHearts', r.oppHearts, hearts(view.hearts.opp, view.heartsMax));
    this.text('myHearts', r.myHearts, hearts(view.hearts.me, view.heartsMax));
    this.text('round', r.round, view.round > 0 ? `Round ${view.round}` : '');
    this.text('status', r.status, statusText(view));
    this.text('timer', r.timer, view.secondsLeft === null ? '' : `${view.secondsLeft}s`);
    this.attr(
      'timerBar',
      r.timerBar,
      'style',
      `width:${((view.timeFraction ?? 0) * 100).toFixed(1)}%`,
    );
    this.attr('phase', this.root!, 'data-phase', view.phase);

    // Card slots
    const reveal = view.reveal;
    if (reveal) {
      this.fillSlot(
        'opp',
        r.oppSlot,
        reveal.cards.opp,
        reveal.autoPicked.opp,
        reveal.loser === 'opp' ? 'lost' : reveal.loser === 'me' ? 'won' : 'tie',
      );
      this.fillSlot(
        'my',
        r.mySlot,
        reveal.cards.me,
        reveal.autoPicked.me,
        reveal.loser === 'me' ? 'lost' : reveal.loser === 'opp' ? 'won' : 'tie',
      );
    } else {
      this.fillSlot(
        'opp',
        r.oppSlot,
        view.oppLocked ? 'back' : null,
        false,
        view.oppLocked ? 'locked' : 'empty',
      );
      this.fillSlot('my', r.mySlot, view.myPick, false, view.myPick ? 'locked' : 'empty');
    }

    // Hand
    for (const [card, button] of r.buttons) {
      const selected = view.myPick === card;
      this.attr(`btn-dis-${card}`, button, 'aria-disabled', String(!view.canPick));
      this.attr(`btn-sel-${card}`, button, 'aria-pressed', String(selected));
      button.disabled = !view.canPick;
    }

    // Result overlay
    if (view.result) {
      const res = view.result;
      const interrupted = res.reason === 'void_crash';
      const title = interrupted
        ? 'Match interrupted'
        : res.winner === 'me'
          ? 'You won!'
          : res.winner === 'opp'
            ? 'You lost'
            : 'No winner';
      const detail = interrupted
        ? 'The server restarted during your match. It has been settled automatically.'
        : res.winner === null
          ? `Both players were idle. Your ${formatCents(view.wagerCents)} stake was refunded.`
          : res.winner === 'me'
            ? `You won the ${formatCents(res.payoutCents)} pot${res.reason === 'forfeit_afk' ? ' — your opponent forfeited (idle).' : '.'}`
            : `You lost your ${formatCents(view.wagerCents)} stake${res.reason === 'forfeit_afk' ? ' — you were idle for 3 rounds.' : '.'}`;
      this.text('resultTitle', r.resultTitle, title);
      this.text(
        'resultDetail',
        r.resultDetail,
        `${detail} Balance: ${formatCents(res.balanceCents)}`,
      );
      if (r.result.hidden) r.result.hidden = false;
    } else if (!r.result.hidden) {
      r.result.hidden = true;
    }
  }

  playCue<K extends keyof MatchCues>(cue: K, payload: MatchCues[K]): void {
    if (!this.root) return;
    if (cue === 'heartLost') {
      const who = (payload as MatchCues['heartLost']).who;
      this.flash(who === 'me' ? this.refs.myHearts : this.refs.oppHearts, 'is-hit', 600);
    } else if (cue === 'roundRevealed') {
      this.flash(this.refs.oppSlot.root, 'is-flip', 400);
      this.flash(this.refs.mySlot.root, 'is-flip', 400);
    } else if (cue === 'opponentLocked') {
      this.flash(this.refs.oppSlot.root, 'is-pop', 300);
    }
  }

  unmount(): void {
    for (const t of this.timeouts) clearTimeout(t);
    this.timeouts.clear();
    this.root?.remove();
    this.root = null;
    this.host = null;
    this.last.clear();
    this.avatarKey = '';
  }

  // ── helpers ──

  private slot(testId: string): Slot {
    const root = el('div', 'battle__slot', { 'data-testid': testId });
    const glyph = el('span', 'battle__slot-glyph');
    const label = el('span', 'battle__slot-label');
    const badge = el('span', 'battle__badge', { 'data-testid': `${testId}-random`, hidden: '' });
    badge.textContent = 'Random card!';
    root.append(glyph, label, badge);
    return { root, glyph, label, badge };
  }

  private fillSlot(
    key: string,
    slot: Slot,
    card: Card | 'back' | null,
    random: boolean,
    state: 'empty' | 'locked' | 'won' | 'lost' | 'tie',
  ) {
    const glyph = card === null ? '' : card === 'back' ? CARD_BACK_GLYPH : CARD_SKINS[card].glyph;
    const label =
      card === null
        ? key === 'opp'
          ? 'Thinking…'
          : ''
        : card === 'back'
          ? 'Locked in'
          : CARD_SKINS[card].label;
    this.text(`${key}-glyph`, slot.glyph, glyph);
    this.text(`${key}-label`, slot.label, label);
    this.attr(`${key}-state`, slot.root, 'data-state', state);
    if (slot.badge.hidden === random) slot.badge.hidden = !random;
  }

  private text(key: string, node: HTMLElement, value: string) {
    if (this.last.get(key) === value) return;
    this.last.set(key, value);
    node.textContent = value;
  }

  private attr(key: string, node: Element, name: string, value: string) {
    const k = `${key}@${name}`;
    if (this.last.get(k) === value) return;
    this.last.set(k, value);
    node.setAttribute(name, value);
  }

  private flash(node: HTMLElement, className: string, ms: number) {
    node.classList.remove(className);
    void node.offsetWidth; // restart the CSS animation
    node.classList.add(className);
    const t = setTimeout(() => {
      node.classList.remove(className);
      this.timeouts.delete(t);
    }, ms);
    this.timeouts.add(t);
  }
}

const hearts = (left: number, max: number) =>
  '♥'.repeat(left) + '♡'.repeat(Math.max(0, max - left));

function statusText(view: MatchView): string {
  switch (view.phase) {
    case 'intro':
      return `Match found! ${formatCents(view.wagerCents)} each — get ready…`;
    case 'picking':
      return view.oppLocked ? 'Opponent locked in — pick your card!' : 'Pick your card';
    case 'waiting':
      if (!view.myPick) return "Time's up — a random card is picked for you";
      return view.oppLocked ? 'Revealing…' : `Locked in. Waiting for ${view.opponent.username}…`;
    case 'revealing': {
      const r = view.reveal;
      if (!r) return '';
      if (r.loser === null) return 'Tie — no hearts lost';
      return r.loser === 'opp' ? 'You won the round!' : 'You lost a heart';
    }
    case 'ended':
      return 'Match over';
  }
}
