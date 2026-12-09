/**
 * Composition root for the client: one API client and one instance of each controller.
 * Screens import from here; they never construct their own.
 */
import { createApi, createRealtime, createSession } from '@jnp/client-core';
import { WS_PATH } from '@jnp/shared';

export const api = createApi();
export const session = createSession(api);

const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${WS_PATH}`;
/** Socket + matchmaking + match stores. Connects automatically while logged in. */
export const realtime = createRealtime(session, { url: wsUrl });
