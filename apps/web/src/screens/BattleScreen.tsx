import { selectMatchView } from '@rps/client-core';
import { useEffect, useRef } from 'react';
import { realtime } from '../client';
import { useStore } from '../hooks/useStore';
import { createBattleRenderer } from '../renderers/battle';

/**
 * Hosts the battle renderer. React only provides the container element and the lifecycle;
 * the renderer draws, fed by the match store + server clock every animation frame.
 */
export function BattleScreen() {
  const container = useRef<HTMLDivElement>(null);
  const { status } = useStore(realtime.connection.store);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const { match, connection } = realtime;
    const renderer = createBattleRenderer();
    renderer.mount(el, {
      pick: (card) => match.intents.pickCard(card),
      dismiss: () => match.intents.dismiss(),
    });

    let frame = 0;
    const tick = () => {
      const current = match.store.get().current;
      if (current) renderer.update(selectMatchView(current, connection.serverNow()));
      frame = requestAnimationFrame(tick);
    };
    tick();
    const offCues = match.cues.onAny((cue, payload) => renderer.playCue(cue, payload));

    return () => {
      cancelAnimationFrame(frame);
      offCues();
      renderer.unmount();
    };
  }, []);

  return (
    <>
      {(status === 'reconnecting' || status === 'connecting') && (
        <p className="banner" role="status" data-testid="reconnecting">
          Connection lost — reconnecting… The round timer keeps running on the server.
        </p>
      )}
      <div ref={container} className="battle-host" />
    </>
  );
}
