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
// Every request bound for the leak host or a CDN is recorded and answered here, so nothing
// leaves the runner. A request the browser refused (policy or sandbox) is never made at all.
const requested = new Set();
await context.route(/^https:\/\/(example\.org|cdn\.jsdelivr\.net)\//, (route) => {
  const where = new URL(route.request().url());
  const what = where.hostname === 'example.org' ? where.pathname.replace('/leak/', '') : 'cdn';
  requested.add(what);
  // A server that never answers: held open, so the frame never loads the other page.
  if (what === 'stall' || what === 'swap') {
    return new Promise(() => {});
  }
  return route.fulfill({ contentType: 'text/html', body: '<h1>Someone else’s page</h1>' });
});
const page = await context.newPage();
// Any page after the note's own is a window a figure opened.
const popups = [];
context.on('page', (opened) => popups.push(opened.url()));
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

const widgetResponses = [];
page.on('response', (response) => {
  if (/\/artifacts\/[^/]+\/content$/.test(response.url()) && response.status() === 200) {
    response.allHeaders().then((headers) => {
      if ((headers['content-type'] ?? '').startsWith('text/html')) {
        widgetResponses.push(response);
      }
    });
  }
});

// DEBUG (temporary): what the page does after it opens.
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
page.on('pageerror', (error) => console.log(`DEBUG ${at()} pageerror: ${error.stack ?? error.message}`));
page.on('framenavigated', (frame) => {
  console.log(`DEBUG ${at()} navigated ${frame === page.mainFrame() ? 'main' : 'frame'}: ${frame.url().slice(0, 120)}`);
});
page.on('requestfinished', async (request) => {
  if (request.url().startsWith(url)) {
    const response = await request.response().catch(() => null);
    console.log(`DEBUG ${at()} ${request.method()} ${request.url().slice(url.length, url.length + 140)} ${response?.status()}`);
  }
});
page.on('requestfailed', (request) => {
  console.log(`DEBUG ${at()} failed ${request.url().slice(0, 140)} ${request.failure()?.errorText}`);
});
page.on('console', (message) => {
  if (message.type() === 'warning' || message.type() === 'log') {
    console.log(`DEBUG ${at()} console ${message.type()}: ${message.text().slice(0, 300)}`);
  }
});
page.on('dialog', (dialog) => {
  console.log(`DEBUG ${at()} dialog ${dialog.type()}: ${dialog.message().slice(0, 200)}`);
  dialog.dismiss().catch(() => {});
});
const beat = setInterval(async () => {
  const started = Date.now();
  const answer = await Promise.race([
    page.evaluate(() => document.body.innerText.slice(0, 80).replace(/\s+/g, ' ')).catch((e) => `error ${e.message}`),
    new Promise((resolve) => setTimeout(() => resolve('NO ANSWER in 4s'), 4000)),
  ]);
  console.log(`DEBUG ${at()} heartbeat ${Date.now() - started}ms: ${answer}`);
}, 5000);
await page.goto(`/c/${seed.note}`);
const cdp = await context.newCDPSession(page);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 2000 });
await cdp.send('Profiler.start');
setTimeout(async () => {
  console.log(`DEBUG ${at()} stopping the profiler`);
  const stopped = await Promise.race([
    cdp.send('Profiler.stop').catch((e) => ({ error: e.message })),
    new Promise((resolve) => setTimeout(() => resolve({ error: 'no answer in 20s' }), 20000)),
  ]);
  if (!stopped.profile) {
    console.log(`DEBUG profiler: ${stopped.error}`);
    return;
  }
  const { nodes, samples, timeDeltas } = stopped.profile;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const self = new Map();
  samples.forEach((id, i) => {
    const { functionName, url: where, lineNumber, columnNumber } = byId.get(id).callFrame;
    const key = `${functionName || '(anon)'} ${where.replace(url, '')}:${lineNumber}:${columnNumber}`;
    self.set(key, (self.get(key) ?? 0) + (timeDeltas[i] ?? 0));
  });
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
  for (const [key, us] of top) {
    console.log(`DEBUG profile ${(us / 1000).toFixed(0)}ms ${key}`);
  }
  // The stacks of the hottest JS frames, outermost last, with the code around each.
  const parent = new Map();
  for (const node of nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const hot = new Map();
  samples.forEach((id) => hot.set(id, (hot.get(id) ?? 0) + 1));
  const hottest = [...hot.entries()]
    .filter(([id]) => byId.get(id).callFrame.url)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  const sources = new Map();
  for (const [id, count] of hottest) {
    console.log(`DEBUG stack (${count} samples):`);
    for (let at2 = id, depth = 0; at2 != null && depth < 25; at2 = parent.get(at2), depth++) {
      const { functionName, url: where, lineNumber, columnNumber } = byId.get(at2).callFrame;
      let code = '';
      if (where.startsWith(url) && depth < 8) {
        if (!sources.has(where)) {
          sources.set(where, await context.request.get(where).then((r) => r.text()).catch(() => ''));
        }
        const line = sources.get(where).split('\n')[lineNumber] ?? '';
        code = line.slice(Math.max(0, columnNumber - 80), columnNumber + 160);
      }
      console.log(`DEBUG   ${functionName || '(anon)'} ${where.replace(url, '')}:${lineNumber}:${columnNumber} ${code}`);
    }
  }
}, 25000);
await page.getByText('Diversity is higher').first().waitFor({ timeout: 60_000 });

const figure = page.locator('iframe[title="Interactive figure: widget_001.html"]');
const frame = page.frameLocator('iframe[title="Interactive figure: widget_001.html"]');
const card = page.getByTestId('note-cell-interactive').filter({ has: figure });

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
      await figure.scrollIntoViewIfNeeded();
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
  await figure.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1500);
  await gesture(() => frame.locator('circle[data-id="S5"]').hover(), 'Sample S5: Shannon 3.81');
  await gesture(() => frame.locator('circle[data-id="S3"]').click(), 'Selected S3');
  await shot('01-interactive-figure', card);
});

await step('02-figure-reaches-nothing', async () => {
  // The page itself reports what it could reach; the frame gives it no origin and no network.
  await frame.getByText('fetch blocked, cdn blocked, parent blocked, storage blocked').waitFor({
    timeout: 30_000,
  });
  const sandbox = await figure.getAttribute('sandbox');
  if (sandbox !== 'allow-scripts allow-downloads') {
    throw new Error(`the frame's sandbox is "${sandbox}"`);
  }
  // The page is the frame's own document: there is no address to open it at, in a new tab or
  // anywhere else, outside the sandbox.
  if ((await figure.getAttribute('src')) !== null || !(await figure.getAttribute('srcdoc'))) {
    throw new Error('the figure is not the frame’s own document');
  }
  // The route the app reads it from hands it over as a sandboxed download, never as a page.
  const served = widgetResponses[0];
  if (!served) {
    throw new Error('the app never read the figure');
  }
  const headers = await served.allHeaders();
  if (!/^attachment;/.test(headers['content-disposition'] ?? '')) {
    throw new Error(`the figure is served as "${headers['content-disposition']}"`);
  }
  if (!/^sandbox;/.test(headers['content-security-policy'] ?? '')) {
    throw new Error(`the figure is served with policy "${headers['content-security-policy']}"`);
  }
});

await step('03-plotly-png', async () => {
  // A real plotly figure saves itself as a PNG, which is a download, not leaving the frame.
  const plotly = page.locator('iframe[title="Interactive figure: widget_002.html"]');
  const inside = page.frameLocator('iframe[title="Interactive figure: widget_002.html"]');
  await plotly.scrollIntoViewIfNeeded();
  await inside.locator('.main-svg').first().waitFor({ timeout: 30_000 });
  await inside.locator('.main-svg').first().hover();
  const saved = page.waitForEvent('download', { timeout: 30_000 });
  await inside
    .locator(
      '.modebar-btn[data-title="Download plot as a PNG"], .modebar-btn[data-title="Download plot as a png"]',
    )
    .first()
    .click();
  const file = await saved;
  console.log(`plotly saved ${file.suggestedFilename()}`);
  if (!file.suggestedFilename().endsWith('.png')) {
    throw new Error(`plotly saved ${file.suggestedFilename()}`);
  }
  await page.waitForTimeout(2000);
  if (!(await plotly.isVisible())) {
    throw new Error('saving the PNG took the figure down');
  }
  await shot('03-plotly-png', page.getByTestId('note-cell-interactive').first());
});

await step('04-escapes-refused', async () => {
  const left = (name) => page.getByText(`${name} tried to open another page`);
  // The pages that move their own frame: give them time to try, then look at everything.
  await Promise.all(
    ['navigate.html', 'refresh.html', 'stall.html', 'swap.html'].map((name) =>
      left(name)
        .waitFor({ timeout: 20_000 })
        .catch(() => {}),
    ),
  );
  await page.waitForTimeout(3000);
  // Each page's script did run, so what it tried was refused rather than never attempted.
  for (const name of ['comment', 'script-first', 'head-x', 'bom']) {
    await page
      .frameLocator(`iframe[title="Interactive figure: ${name}.html"]`)
      .locator('html[data-ran="yes"]')
      .waitFor({ state: 'attached', timeout: 10_000 });
  }
  const seen = [...requested].sort();
  console.log(`requests that left a frame: ${seen.join(', ') || 'none'}`);
  // Only a frame moving itself may make a request; anything else got through the frame.
  const through = seen.filter((what) => !['navigate', 'refresh', 'stall', 'swap'].includes(what));
  if (through.length) {
    throw new Error(`these got past the frame: ${through.join(', ')}`);
  }
  if (popups.length) {
    throw new Error(`a page opened a window: ${popups.join(', ')}`);
  }
  if (!page.url().endsWith(`/c/${seed.note}`)) {
    throw new Error(`the note itself was moved to ${page.url()}`);
  }
  // A frame may still navigate itself, and that request may leave (the sandbox allows it and no
  // policy can stop it); the figure must be gone as soon as it starts, before the other page
  // answers, and even when it never does.
  for (const name of ['navigate.html', 'refresh.html', 'stall.html', 'swap.html']) {
    const what = name.replace('.html', '');
    const gone = await left(name).isVisible();
    console.log(
      `${name}: request ${requested.has(what) ? 'made' : 'not made'}, figure ${gone ? 'taken down' : 'still shown'}`,
    );
    if (!gone) {
      throw new Error(`${name} started to leave its frame and the note still shows it`);
    }
  }
  await shot('04-escapes-refused', page.getByTestId('note-cell-interactive').last());
});

await step('05-structure-viewer', async () => {
  const canvas = page.getByTestId('note-cell-structure-canvas');
  await canvas.waitFor({ timeout: 60_000 });
  await canvas.locator('canvas').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  await shot('05-structure-viewer', page.getByTestId('note-cell-structures'));
  // A viewer that drew nothing is a flat white rectangle, and compresses to almost nothing.
  const drawn = statSync('screens/05-structure-viewer.png').size;
  if (drawn < 8000) {
    throw new Error(`the viewer drew nothing (${drawn} bytes)`);
  }
});

await step('06-structure-turned', async () => {
  const box = await page.getByTestId('note-cell-structure-canvas').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2 + 60, { steps: 12 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Sticks' }).click();
  await shot('06-structure-turned', page.getByTestId('note-cell-structures'));
});

clearInterval(beat);
await step('07-note', async () => {
  await page.getByRole('button', { name: 'Cartoon' }).click();
  await shot('07-note');
});

await context.close();
await browser.close();

if (failed.length) {
  console.log(`failed: ${failed.join(', ')}`);
  process.exit(1);
}
