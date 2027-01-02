// Drives the notes seeded by outputs.sh: the interactive figure's frame and the structure viewer,
// then the code editors in three browsers. Each step is recorded on its own, so a step that fails
// leaves a screenshot of the page as it was and the rest still run; the script fails at the end if
// any step failed.
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium, firefox, webkit } = createRequire('/tmp/outputs-runner/')('playwright');
const url = 'http://localhost:3080';
const seed = JSON.parse(
  readFileSync(`${process.env.RUNNER_TEMP ?? '/tmp'}/outputs-seed.json`, 'utf8'),
);
const failed = [];

/** A browser window where the notes' owner is signed in. */
async function signIn(browser, options) {
  const context = await browser.newContext({
    baseURL: url,
    viewport: { width: 1280, height: 960 },
    ...options,
  });
  const login = await context.request.post('/api/auth/login', {
    data: { email: 'owner@example.org', password: seed.password },
  });
  if (!login.ok()) {
    throw new Error(`the notes' owner cannot sign in: ${login.status()}`);
  }
  return context;
}

// SwiftShader draws the structure: the runner has no GPU.
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const context = await signIn(browser);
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

async function step(name, action, shown = page) {
  try {
    await action();
    console.log(`ok ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}: ${error.message}`);
    await shown.screenshot({ path: `screens/${name}-failed.png` }).catch(() => {});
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

await page.goto(`/c/${seed.note}`);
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

await step('07-note', async () => {
  await page.getByRole('button', { name: 'Cartoon' }).click();
  await shot('07-note');
});

await context.close();
await browser.close();

// The code editors and the signs of cited sites come from the app. In each browser every request to
// another host is refused and recorded, and there must be none.
for (const engine of [chromium, firefox, webkit]) {
  const visited = await engine.launch();
  // Without a service worker every request passes here.
  const visit = await signIn(visited, { serviceWorkers: 'block' });
  const outside = new Set();
  await visit.route(
    ({ protocol, origin }) => protocol.startsWith('http') && origin !== url,
    (route) => {
      outside.add(route.request().url());
      return route.abort();
    },
  );
  const tab = await visit.newPage();
  const workers = [];
  const complaints = [];
  let encoding;
  tab.on('worker', (worker) => workers.push(worker.url()));
  tab.on('console', (message) => {
    if (/web worker/i.test(message.text())) {
      complaints.push(message.text());
    }
  });
  tab.on('response', (response) => {
    if (/\/assets\/monaco\/[\d.]+\/vs\/loader\.js$/.test(response.url())) {
      encoding = response.headers()['content-encoding'];
    }
  });

  const check = (name, action) =>
    step(
      `${name}-${engine.name()}`,
      async () => {
        await action();
        await tab.screenshot({ path: `screens/${name}-${engine.name()}.png` });
      },
      tab,
    );
  const shows = (editor, text) =>
    editor.locator('.view-line', { hasText: text }).first().waitFor({ timeout: 60_000 });
  const types = async (editor, text) => {
    await editor.locator('.view-line').first().click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(text);
    await shows(editor, text);
  };

  await check('08-r-cell', async () => {
    await tab.goto(`/c/${seed.codeNote}`);
    await tab.getByRole('button', { name: 'Edit code' }).click({ timeout: 60_000 });
    const editor = tab.locator('.monaco-editor').first();
    await shows(editor, 'diversity <- vegan::diversity(counts)');
    // A comment in italics: the editor also fetched its rules for R.
    await editor.locator('.view-line .mtki', { hasText: 'Shannon' }).first().waitFor();
    await types(editor, ' of one cell');
  });

  await check('09-review', async () => {
    await tab.goto(`/c/${seed.codeNote}`);
    await tab.getByRole('button', { name: 'Open review' }).click({ timeout: 60_000 });
    const script = tab.getByRole('region', { name: 'R/plot.R' });
    await shows(script.locator('.monaco-editor').first(), 'plot_diversity <- function(data)');
  });

  await check('10-artifact-code', async () => {
    await tab.goto(`/c/${seed.artifactNote}`);
    const open = tab.getByRole('button', { name: /^Open artifact: samples\.py/ });
    await open.click({ timeout: 60_000 });
    const editor = tab.locator('#artifacts-code .monaco-editor').first();
    await shows(editor, 'samples = 24');
    await types(editor, ' + 1');
  });

  await check('11-cited-sites', async () => {
    await tab.getByRole('button', { name: /^Searched the web/ }).click();
    const source = tab.getByRole('link', { name: /The DESeq2 package/ });
    await source.getByRole('img', { name: 'bioconductor.org' }).waitFor({ timeout: 30_000 });
    await tab.waitForTimeout(500);
  });

  await check('12-all-from-the-app', async () => {
    if (outside.size) {
      throw new Error(`asked of other hosts: ${[...outside].join(', ')}`);
    }
    if (encoding !== 'gzip') {
      throw new Error(`the editor is sent with encoding "${encoding}"`);
    }
    if (!workers.some((address) => address.startsWith('blob:')) || complaints.length) {
      throw new Error(`the editor has no workers of its own: ${complaints.join('; ')}`);
    }
  });
  await visit.close();
  await visited.close();
}

if (failed.length) {
  console.log(`failed: ${failed.join(', ')}`);
  process.exit(1);
}
