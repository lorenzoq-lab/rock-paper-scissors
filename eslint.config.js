// @ts-check
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Architecture boundaries (see context.md §4 and §7).
 * Dependencies flow one way: shared ← game-core ← server / client-core ← web.
 * These rules make a boundary violation a lint error instead of a code-review catch.
 */
// Bare built-in names go in `paths` (exact match). In `patterns` they would use gitignore
// matching and also block local files like './http'.
const NODE_BUILTIN_NAMES = ['fs', 'path', 'http', 'https', 'net', 'crypto', 'os', 'child_process'];
/** @param {string} message */
const noNodeApis = (message) => ({
  paths: NODE_BUILTIN_NAMES.map((name) => ({ name, message })),
  pattern: { group: ['node:*'], message },
});

export default defineConfig(
  globalIgnores(['**/node_modules/', '**/dist/', '**/coverage/', 'apps/server/drizzle/']),

  js.configs.recommended,
  tseslint.configs.recommended,

  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'always'],
    },
  },

  // Node-side code
  {
    files: [
      'apps/server/**/*.ts',
      '*.js',
      '*.ts',
      'apps/*/*.config.ts',
      'apps/*/scripts/**/*.{js,mjs,ts}',
      'e2e/**/*.ts',
    ],
    languageOptions: { globals: globals.node },
  },

  // Browser-side code
  {
    files: ['apps/web/src/**/*.{ts,tsx}', 'packages/client-core/src/**/*.ts'],
    languageOptions: { globals: globals.browser },
  },

  // shared: no runtime deps beyond zod, no I/O
  {
    files: ['packages/shared/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: noNodeApis('shared must stay runtime-agnostic (no Node APIs).').paths,
          patterns: [
            { group: ['@rps/*'], message: 'shared must not depend on other workspace packages.' },
            noNodeApis('shared must stay runtime-agnostic (no Node APIs).').pattern,
          ],
        },
      ],
    },
  },

  // game-core: pure engine — no I/O, no timers, no ambient randomness
  {
    files: ['packages/game-core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: noNodeApis('game-core must be pure (no I/O).').paths,
          patterns: [
            {
              group: ['@rps/*', '!@rps/shared'],
              message: 'game-core may only depend on @rps/shared.',
            },
            noNodeApis('game-core must be pure (no I/O).').pattern,
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'setTimeout', message: 'Timers belong in the server MatchService, not game-core.' },
        {
          name: 'setInterval',
          message: 'Timers belong in the server MatchService, not game-core.',
        },
        { name: 'fetch', message: 'game-core must be pure (no I/O).' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Math', property: 'random', message: 'Inject an RNG instead.' },
        { object: 'Date', property: 'now', message: 'Inject a clock / pass time as an event.' },
      ],
    },
  },

  // client-core: framework-agnostic — no React, no DOM rendering
  {
    files: ['packages/client-core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react-dom', 'react/*', 'pixi.js'],
              message: 'client-core must not depend on a UI framework.',
            },
            {
              group: ['@rps/server'],
              message: 'client-core talks to the server over the protocol only.',
            },
          ],
        },
      ],
    },
  },

  // web: presentation only — go through client-core, never the socket or engine directly
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@rps/game-core'],
              message: 'UI must not run game rules; read view-models from @rps/client-core.',
            },
            { group: ['@rps/server'], message: 'UI must not import server code.' },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'WebSocket',
          message: 'Use intents from @rps/client-core instead of opening sockets in the UI.',
        },
      ],
    },
  },
);
