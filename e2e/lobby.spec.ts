/**
 * Public lobby flow: create → share link → join via link (signing up there) → challenge with a
 * custom wager and hearts → accept → play → both land back in the lobby.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';

let n = 0;
const uniq = (tag: string) => `${tag}${Date.now() % 100_000}${++n}`;

async function signUp(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(`pw-${username}-e2e`);
  await page.getByRole('button', { name: /Create account/ }).click();
}

async function newPlayer(browser: Browser, tag: string, url = '/') {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  const username = uniq(tag);
  await signUp(page, username);
  return { page, context, username };
}

async function playRoundAsWinner(a: Page, b: Page, round: number) {
  await expect(a.getByTestId('round')).toHaveText(`Round ${round}`);
  await expect(a.getByTestId('pick-rock')).toBeEnabled();
  await expect(b.getByTestId('pick-scissors')).toBeEnabled();
  await a.getByTestId('pick-rock').click();
  await b.getByTestId('pick-scissors').click();
}

test('create a lobby, invite by link, challenge, play, and return to the lobby', async ({
  browser,
}) => {
  // A creates a lobby and becomes its host.
  const a = await newPlayer(browser, 'host');
  await expect(a.page.getByTestId('balance')).toHaveText('$50');
  await a.page.getByTestId('create-lobby').click();
  await expect(a.page).toHaveURL(/\/lobby\/[a-z0-9]{8}$/);
  await expect(a.page.getByTestId(`lobby-player-${a.username}`)).toContainText('Host');
  const link = await a.page.getByTestId('lobby-link').inputValue();
  expect(link).toBe(a.page.url());

  // B opens the shared link with no account, signs up right there, and lands in the lobby.
  const bContext = await browser.newContext();
  const bPage = await bContext.newPage();
  await bPage.goto(link);
  await expect(bPage.getByText('Log in or create an account to join the lobby.')).toBeVisible();
  const bName = uniq('guest');
  await signUp(bPage, bName);
  const b = { page: bPage, context: bContext, username: bName };
  await expect(b.page).toHaveURL(link);
  await expect(b.page.getByTestId(`lobby-player-${a.username}`)).toContainText('Host');
  await expect(a.page.getByTestId(`lobby-player-${b.username}`)).toBeVisible();

  // Someone browsing the home page sees the lobby in the directory with 2 players.
  const c = await newPlayer(browser, 'browser');
  await expect(c.page.getByTestId('lobby-directory')).toContainText(a.username);
  await expect(c.page.getByTestId('lobby-directory')).toContainText('2/8');

  // A challenges B: $10 stake, 4 hearts.
  await a.page.getByTestId(`challenge-${b.username}`).click();
  await a.page.getByTestId('challenge-wager').fill('10');
  await a.page.getByTestId('challenge-hearts').selectOption('4');
  await a.page.getByTestId('challenge-send').click();
  await expect(a.page.getByTestId('challenge-outgoing')).toContainText(b.username);
  await expect(b.page.getByTestId('challenge-incoming')).toContainText(
    '$10 stake each · 4 hearts · winner takes $20',
  );
  await b.page.getByTestId('challenge-accept').click();

  // The match uses the challenge's settings.
  await expect(a.page.getByTestId('battle')).toBeVisible();
  await expect(b.page.getByTestId('battle')).toBeVisible();
  await expect(a.page.getByTestId('pot')).toHaveText('Pot $20');
  await expect(a.page.getByTestId('my-hearts')).toHaveText('♥♥♥♥');
  // C joins the lobby mid-match: both players show "In a match" and can't be challenged.
  await c.page.goto(link);
  for (const name of [a.username, b.username]) {
    await expect(c.page.getByTestId(`lobby-player-${name}`)).toContainText('In a match');
    await expect(c.page.getByTestId(`challenge-${name}`)).toBeDisabled();
  }

  for (const round of [1, 2, 3, 4]) await playRoundAsWinner(a.page, b.page, round);

  await expect(a.page.getByTestId('result-title')).toHaveText('You won!');
  await expect(a.page.getByTestId('result-detail')).toContainText('You won the $20 pot');
  await expect(a.page.getByTestId('result-detail')).toContainText('Balance: $60');
  await expect(b.page.getByTestId('result-detail')).toContainText('Balance: $40');

  // Both return to the same lobby, still together.
  await a.page.getByTestId('back').click();
  await b.page.getByTestId('back').click();
  await expect(a.page).toHaveURL(link);
  await expect(a.page.getByTestId(`lobby-player-${b.username}`)).toBeVisible();
  await expect(b.page.getByTestId(`lobby-player-${a.username}`)).toBeVisible();
  await expect(a.page.getByTestId(`lobby-player-${b.username}`)).not.toContainText('In a match');

  // B challenges back; A declines; B is told.
  await b.page.getByTestId(`challenge-${a.username}`).click();
  await b.page.getByTestId('challenge-wager').fill('1');
  await b.page.getByTestId('challenge-send').click();
  await a.page.getByTestId('challenge-decline').click();
  await expect(b.page.getByTestId('challenge-notice')).toHaveText(
    new RegExp(`${a.username} declined your challenge`),
  );

  // Leaving updates everyone; the host role passes to B.
  await a.page.getByTestId('lobby-leave').click();
  await expect(a.page).toHaveURL(/\/$/);
  await expect(b.page.getByTestId(`lobby-player-${b.username}`)).toContainText('Host');
  await expect(b.page.getByTestId(`lobby-player-${a.username}`)).toHaveCount(0);

  for (const ctx of [a.context, b.context, c.context]) await ctx.close();
});

test('a closed or unknown lobby link explains itself', async ({ browser }) => {
  const p = await newPlayer(browser, 'lost', '/lobby/doesnotexist');
  await expect(p.page.getByTestId('lobby-gone')).toContainText('does not exist or has closed');
  await p.page.getByRole('button', { name: 'Back to home' }).click();
  await expect(p.page.getByTestId('create-lobby')).toBeVisible();
  await p.context.close();
});
