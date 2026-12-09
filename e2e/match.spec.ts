/**
 * Two real browsers (separate cookie jars = two players) play a $5 match through the UI.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';

let n = 0;
const name = (tag: string) => `${tag}${Date.now() % 100_000}${++n}`;

async function newPlayer(browser: Browser, tag: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  /** Every WebSocket frame this player's browser received. */
  const frames: string[] = [];
  page.on('websocket', (ws) => ws.on('framereceived', (f) => frames.push(String(f.payload))));

  await page.goto('/');
  const username = name(tag);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(`pw-${username}-e2e`);
  await page.getByRole('radio', { name: 'Triangle' }).click();
  await page.getByRole('button', { name: /Create account/ }).click();
  await expect(page.getByTestId('balance')).toHaveText('$50');
  return { page, frames, username, context };
}

const pick = (page: Page, card: 'rock' | 'paper' | 'scissors') =>
  page.getByTestId(`pick-${card}`).click();

async function waitForPicking(page: Page, round: number) {
  await expect(page.getByTestId('round')).toHaveText(`Round ${round}`);
  await expect(page.getByTestId(`pick-rock`)).toBeEnabled();
}

test('two players queue for $5, play a full match, and the pot is paid out', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'alice');
  const b = await newPlayer(browser, 'bob');

  // A queues; B sees the live count go up.
  await a.page.getByTestId('pool-500-join').click();
  await expect(a.page.getByTestId('searching')).toBeVisible();
  await expect(b.page.getByTestId('pool-500-count')).toHaveText('1 waiting');

  // B joins the same pool → both are matched.
  await b.page.getByTestId('pool-500-join').click();
  await expect(a.page.getByTestId('battle')).toBeVisible();
  await expect(b.page.getByTestId('battle')).toBeVisible();
  await expect(a.page.getByTestId('opp-name')).toHaveText(b.username);
  await expect(b.page.getByTestId('opp-name')).toHaveText(a.username);

  // Round 1: A locks in rock first. B must see "Locked in" — but not the card.
  await waitForPicking(a.page, 1);
  await waitForPicking(b.page, 1);
  await pick(a.page, 'rock');
  await expect(b.page.getByTestId('opp-card')).toContainText('Locked in');
  const framesBeforeReveal = b.frames.join('\n');
  expect(framesBeforeReveal).toContain('match:opponent_locked');
  expect(framesBeforeReveal).not.toContain('rock'); // A's card never reached B's browser early

  await pick(b.page, 'scissors');
  await expect(b.page.getByTestId('opp-card')).toContainText('Rock');
  await expect(b.page.getByTestId('my-hearts')).toHaveText('♥♥♡');

  // Rounds 2–3: A keeps winning.
  for (const round of [2, 3]) {
    await waitForPicking(a.page, round);
    await waitForPicking(b.page, round);
    await pick(a.page, 'rock');
    await pick(b.page, 'scissors');
  }

  await expect(a.page.getByTestId('result-title')).toHaveText('You won!');
  await expect(b.page.getByTestId('result-title')).toHaveText('You lost');
  await expect(a.page.getByTestId('result-detail')).toContainText('Balance: $55');
  await expect(b.page.getByTestId('result-detail')).toContainText('Balance: $45');

  // Back to the lobby: balances are the server's.
  await a.page.getByTestId('back').click();
  await b.page.getByTestId('back').click();
  await expect(a.page.getByTestId('balance')).toHaveText('$55');
  await expect(b.page.getByTestId('balance')).toHaveText('$45');

  // Survives a reload (server-side session + balance).
  await a.page.reload();
  await expect(a.page.getByTestId('balance')).toHaveText('$55');

  await a.context.close();
  await b.context.close();
});

test('a player who runs out of time gets a random card, and both players are told', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'ann');
  const b = await newPlayer(browser, 'ben');
  await a.page.getByTestId('pool-1000-join').click();
  await expect(a.page.getByTestId('searching')).toBeVisible();
  await b.page.getByTestId('pool-1000-join').click();

  await waitForPicking(a.page, 1);
  await pick(a.page, 'paper');
  // B never picks. After the 3 s round, the server picks for B.
  await expect(a.page.getByTestId('opp-card-random')).toBeVisible({ timeout: 8_000 });
  await expect(b.page.getByTestId('my-card-random')).toBeVisible();
  await expect(a.page.getByTestId('my-card-random')).toBeHidden();

  await a.context.close();
  await b.context.close();
});
