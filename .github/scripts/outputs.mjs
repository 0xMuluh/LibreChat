// Drives the note seeded by outputs.sh: the interactive figure's frame and the structure
// viewer. Each step is recorded on its own, so a step that fails leaves a screenshot of the
// page as it was and the rest still run; the script fails at the end if any step failed.
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire('/tmp/outputs-runner/')('playwright');
const url = 'http://localhost:3080';
const seed = JSON.parse(
  readFileSync(`${process.env.RUNNER_TEMP ?? '/tmp'}/outputs-seed.json`, 'utf8'),
);
const failed = [];

// SwiftShader draws the structure: the runner has no GPU.
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const context = await browser.newContext({ baseURL: url, viewport: { width: 1280, height: 960 } });
const login = await context.request.post('/api/auth/login', {
  data: { email: 'owner@example.org', password: seed.password },
});
if (!login.ok()) {
  throw new Error(`the note's owner cannot sign in: ${login.status()}`);
}
const page = await context.newPage();
page.on('console', (message) => {
  if (message.type() === 'error') {
    console.log(`console error: ${message.text()}`);
  }
});

async function step(name, action) {
  try {
    await action();
    console.log(`ok ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}: ${error.message}`);
    await page.screenshot({ path: `screens/${name}-failed.png` }).catch(() => {});
  }
}

const shot = async (name, locator) => {
  await page.waitForTimeout(500);
  await (locator ?? page).screenshot({ path: `screens/${name}.png` });
};

await page.goto(`/c/${seed.note}`);
await page.getByText('Diversity is higher').first().waitFor({ timeout: 60_000 });

const frame = page.frameLocator('[data-testid="note-cell-interactive-frame"]');

/** A real pointer gesture in the figure, retried: the note scrolls while its outputs load. */
async function gesture(action, text) {
  for (let attempt = 1; ; attempt++) {
    await action();
    try {
      await frame.getByText(text).waitFor({ timeout: 5_000 });
      return;
    } catch (error) {
      if (attempt === 4) {
        throw error;
      }
      await page.getByTestId('note-cell-interactive-frame').scrollIntoViewIfNeeded();
      await page.waitForTimeout(1000);
    }
  }
}

await step('01-interactive-figure', async () => {
  await frame.locator('#plot').waitFor({ timeout: 30_000 });
  // Let the structure below load first, so the page stops moving under the pointer.
  await page.getByTestId('note-cell-structure-canvas').locator('canvas').first().waitFor({
    timeout: 60_000,
  });
  await page.getByTestId('note-cell-interactive-frame').scrollIntoViewIfNeeded();
  await page.waitForTimeout(1500);
  await gesture(() => frame.locator('circle[data-id="S5"]').hover(), 'Sample S5: Shannon 3.81');
  await gesture(() => frame.locator('circle[data-id="S3"]').click(), 'Selected S3');
  await shot('01-interactive-figure', page.getByTestId('note-cell-interactive'));
});

await step('02-figure-reaches-nothing', async () => {
  // The page itself reports what it could reach; the frame gives it no origin and no network.
  await frame.getByText('fetch blocked, cdn blocked, parent blocked, storage blocked').waitFor({
    timeout: 30_000,
  });
  const sandbox = await page.getByTestId('note-cell-interactive-frame').getAttribute('sandbox');
  if (sandbox !== 'allow-scripts allow-downloads') {
    throw new Error(`the frame's sandbox is "${sandbox}"`);
  }
});

await step('03-structure-viewer', async () => {
  const canvas = page.getByTestId('note-cell-structure-canvas');
  await canvas.waitFor({ timeout: 60_000 });
  await canvas.locator('canvas').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  await shot('03-structure-viewer', page.getByTestId('note-cell-structures'));
  // A viewer that drew nothing is a flat white rectangle, and compresses to almost nothing.
  const drawn = statSync('screens/03-structure-viewer.png').size;
  if (drawn < 8000) {
    throw new Error(`the viewer drew nothing (${drawn} bytes)`);
  }
});

await step('04-structure-turned', async () => {
  const box = await page.getByTestId('note-cell-structure-canvas').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2 + 60, { steps: 12 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Sticks' }).click();
  await shot('04-structure-turned', page.getByTestId('note-cell-structures'));
});

await step('05-note', async () => {
  await page.getByRole('button', { name: 'Cartoon' }).click();
  await shot('05-note');
});

await context.close();
await browser.close();

if (failed.length) {
  console.log(`failed: ${failed.join(', ')}`);
  process.exit(1);
}
