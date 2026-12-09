import { describe, expect, it } from 'vitest';
import { isAllowedOrigin } from './origin';

const dev = { webOrigin: 'http://localhost:5173', isProd: false };
const prod = { webOrigin: 'https://play.example.com', isProd: true };

describe('isAllowedOrigin', () => {
  it('always allows the configured web origin and requests without an Origin header', () => {
    expect(isAllowedOrigin('http://localhost:5173', dev)).toBe(true);
    expect(isAllowedOrigin('https://play.example.com', prod)).toBe(true);
    expect(isAllowedOrigin(undefined, prod)).toBe(true);
  });

  it.each([
    'http://p1.localhost:5173',
    'http://p2.localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
  ])('development: allows loopback origin %s (two-player local testing)', (origin) => {
    expect(isAllowedOrigin(origin, dev)).toBe(true);
  });

  it.each([
    'https://evil.example',
    'http://localhost.evil.example',
    'http://evil-localhost:5173',
    'http://192.168.1.20:5173',
    'null',
    'not a url',
    'file://localhost/x',
  ])('development: still rejects non-loopback origin %s', (origin) => {
    expect(isAllowedOrigin(origin, dev)).toBe(false);
  });

  it.each(['http://p1.localhost:5173', 'http://localhost:5173', 'http://127.0.0.1:3000'])(
    'production: only the exact web origin — rejects %s',
    (origin) => {
      expect(isAllowedOrigin(origin, prod)).toBe(false);
    },
  );
});
