// Run with: node tests/responsive-layout.cjs
// Uses a local Chrome installation; set CHROME_BIN on other platforms.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'neural-layout-'));
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const filename = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!filename.startsWith(`${root}${path.sep}`)) {
    response.writeHead(403).end();
    return;
  }
  fs.readFile(filename, (error, data) => {
    response.writeHead(error ? 404 : 200, {
      'Content-Type': mime[path.extname(filename)] || 'application/octet-stream',
    });
    response.end(error ? '' : data);
  });
});

let chrome;
let sessionId;
let nextId = 0;
const pending = new Map();

function send(method, params = {}, session = sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome timed out: ${method}`));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId: session })}\0`);
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function waitFor(expression) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

async function viewport(width, height) {
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width <= 1024,
  });
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
}

async function navigate(slide) {
  await evaluate(`location.hash = ${JSON.stringify(slide)}`);
  await waitFor(`document.querySelector('[data-slide="${slide}"]').classList.contains('entering') && document.querySelector('.footer .selected') && document.querySelector('[style*="1000000"]').style.display === 'none'`);
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless', '--disable-gpu', '--no-first-run', '--remote-debugging-pipe',
    `--user-data-dir=${profile}`,
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  chrome.stderr.resume();
  let buffer = '';
  chrome.stdio[4].on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const callback = pending.get(message.id);
      if (callback) {
        clearTimeout(callback.timer);
        pending.delete(message.id);
        if (message.error) callback.reject(new Error(JSON.stringify(message.error)));
        else callback.resolve(message.result);
      }
    }
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, undefined);
  ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, undefined));
  await send('Page.enable');
  await viewport(1920, 1080);
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await waitFor("document.querySelector('#intropaint .drawcanvas')?.width === 287 && document.querySelectorAll('#intropaint .barcontainer').length === 10");
  await evaluate('document.fonts.ready');

  // Draw through the browser's input system, rather than modifying canvas pixels.
  const initialProbabilities = await evaluate("[...document.querySelectorAll('#intropaint .bar')].map(e => e.style.cssText).join(',')");
  const input = await evaluate(`(() => {
    const r = document.querySelector('#intropaint .drawcanvas').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 3 };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...input });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, x: input.x, y: input.y + 100 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: input.x, y: input.y + 100 });
  await waitFor(`!document.querySelector('#intropaint .input').classList.contains('background') && [...document.querySelectorAll('#intropaint .bar')].map(e => e.style.cssText).join(',') !== ${JSON.stringify(initialProbabilities)}`);
  console.log('Drawing and prediction passed.');

  const sizes = [[1920, 1080], [1440, 900], [1366, 768], [1280, 720],
    [1180, 820], [1024, 768], [960, 600], [834, 1194], [768, 1024],
    [600, 900], [375, 812], [320, 568]];
  const slides = ['intro', 'training', 'design-network', 'how-does-it-work',
    'what-is-a-neural-network', 'how-does-the-network-learn', 'what-is-training-data'];
  let checks = 0;
  for (const slide of slides) {
    await navigate(slide);
    if (slide === 'training' || slide === 'design-network') {
      await waitFor(`document.querySelector('[data-slide="${slide}"] .drawcanvas').width === 287`);
    }
    for (const language of ['en', 'de', 'es', 'fr', 'nl', 'ar']) {
      const translations = JSON.parse(fs.readFileSync(path.join(root, 'tr', `${language}.json`)));
      await evaluate(`(() => {
        const trigger = document.querySelector('.lang-switcher-trigger');
        if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
        [...document.querySelectorAll('.lang-switcher-menu button')][${['en', 'de', 'es', 'fr', 'nl', 'ar'].indexOf(language)}].click();
      })()`);
      await waitFor(`(() => {
        const label = document.createElement('span');
        label.innerHTML = ${JSON.stringify(translations['nav-button-intro'])};
        return document.querySelector('[data-i18n-str="nav-button-intro"]').textContent === label.textContent;
      })()`);
      for (const [width, height] of sizes) {
        await viewport(width, height);
        const result = await evaluate(`(() => {
          const main = document.querySelector('.main');
          const footer = document.querySelector('.footer');
          const slide = document.querySelector('.slide.entering');
          const nav = footer.querySelector('.navigation');
          const selected = nav.querySelector('.selected').getBoundingClientRect();
          const navBounds = nav.getBoundingClientRect();
          main.scrollTop = 0;
          const first = slide.firstElementChild.getBoundingClientRect();
          const last = slide.lastElementChild.getBoundingClientRect();
          main.scrollTop = main.scrollHeight;
          const reachable = slide.lastElementChild.getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom + 1;
          const panels = [...slide.querySelectorAll('.inputspace, .simplenetwork, .advanced, .bars.vertical')]
            .filter(e => e.getBoundingClientRect().height > 0);
          const panelHeights = panels.map(e => e.getBoundingClientRect().height);
          const inputPanel = slide.querySelector('.inputspace');
          const inputContent = inputPanel?.querySelector('.paint.visible, .training.visible');
          const inputCentered = !inputContent || (() => {
            const panel = inputPanel.getBoundingClientRect();
            const content = inputContent.getBoundingClientRect();
            return Math.abs(content.top + content.height / 2 - panel.top - panel.height / 2) < 1;
          })();
          const network = slide.querySelector('.simplenetwork.visible');
          const bars = slide.querySelector('.bars.vertical');
          let aligned = true;
          if (network && bars) {
            const n = network.getBoundingClientRect();
            const b = bars.getBoundingClientRect();
            const sideBySide = n.right <= b.left;
            aligned = [...bars.querySelectorAll('.bar')].every((bar, i) => {
              const r = bar.getBoundingClientRect();
              const expected = (50 + 400 * i / 9) * n.height / 510;
              return Math.abs(r.top + r.height / 2 - b.top - expected) < 1
                && (!sideBySide || Math.abs(n.top - b.top) < 1);
            });
          }
          return {
            overlap: main.getBoundingClientRect().bottom > footer.getBoundingClientRect().top + 1,
            horizontalOverflow: main.scrollWidth > main.clientWidth + 1,
            rows: new Set([...nav.children].map(e => Math.round(e.getBoundingClientRect().top))).size,
            labelsContained: [...nav.querySelectorAll('.button')].every(button => {
              const b = button.getBoundingClientRect();
              const label = button.querySelector('span').getBoundingClientRect();
              return label.left >= b.left && label.right <= b.right;
            }),
            selectionVisible: selected.left >= navBounds.left - 1 && selected.right <= navBounds.right + 1,
            centered: Math.abs((first.top + last.bottom) / 2 - main.clientHeight / 2) <= 1,
            scrolls: main.scrollHeight > main.clientHeight + 1,
            reachable,
            panelHeights,
            inputCentered,
            introChartConsistent: slide.dataset.slide !== 'intro' || (() => {
              const columns = [...slide.querySelectorAll('.barcontainer')];
              const first = columns[0].getBoundingClientRect();
              return columns.length === 10 && columns.every((column, i) => {
                const bounds = column.getBoundingClientRect();
                const bar = column.querySelector('.bar').getBoundingClientRect();
                const label = column.querySelector('.bartxt').getBoundingClientRect();
                return Math.abs(bounds.bottom - first.bottom) < 1
                  && (i === 0 || bounds.left > columns[i - 1].getBoundingClientRect().left)
                  && Math.abs(bar.width - 20) < 1 && label.top >= bar.bottom - 1;
              });
            })(),
            cardImagesSeparated: [...slide.querySelectorAll('.how > .box')].every(card => {
              const image = card.querySelector('.card-image').getBoundingClientRect();
              const title = card.querySelector('h3').getBoundingClientRect();
              return image.height > 0 && title.top >= image.bottom + 16;
            }),
            aligned,
            diagramAtDisplayResolution: [...slide.querySelectorAll('.simplenetwork canvas')].every(c => {
              const rect = c.getBoundingClientRect();
              return c.width === Math.round(rect.width * devicePixelRatio)
                && c.height === Math.round(rect.height * devicePixelRatio);
            }),
          };
        })()`);
        const context = `${slide}, ${language}, ${width}x${height}`;
        assert.equal(result.overlap, false, `Footer overlap: ${context}`);
        assert.equal(result.horizontalOverflow, false, `Horizontal overflow: ${context}`);
        assert.equal(result.rows, 1, `Menu wrapped: ${context}`);
        assert.equal(result.labelsContained, true, `Menu label escaped its button: ${context}`);
        assert.equal(result.selectionVisible, true, `Selected menu item is offscreen: ${context}`);
        assert.equal(result.reachable, true, `Content cannot be reached by scrolling: ${context}`);
        assert.equal(result.cardImagesSeparated, true, `Card image overlaps its title: ${context}`);
        assert.equal(result.introChartConsistent, true, `Intro chart orientation changed: ${context}`);
        if (!result.scrolls) assert.equal(result.centered, true, `Not centered: ${context}`);
        if (slide === 'training') assert.equal(result.diagramAtDisplayResolution, true, `Diagram resolution: ${context}`);
        if (slide === 'training' || slide === 'design-network') {
          assert.equal(result.panelHeights.length, 3, `Expected three visible panels: ${context}`);
          assert.ok(Math.max(...result.panelHeights) - Math.min(...result.panelHeights) < 1, `Unequal panel heights: ${context}`);
          assert.equal(result.aligned, true, `Neuron/bar alignment: ${context}`);
          assert.equal(result.inputCentered, true, `Input content is not centered: ${context}`);
        }
        checks++;
      }
    }
    console.log(`Layout passed: ${slide}`);
  }

  // Ensure the reflowed training controls still perform a real training step.
  await navigate('training');
  await waitFor("document.querySelector('[data-slide=training] .drawcanvas').width === 287");
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 2, mobile: false,
  });
  await waitFor(`(() => {
    const layers = [...document.querySelectorAll('[data-slide=training] .simplenetwork canvas')];
    return layers.every(c => c.width === Math.round(c.getBoundingClientRect().width * 2)
      && c.height === Math.round(c.getBoundingClientRect().height * 2));
  })()`);
  await viewport(320, 568);
  await evaluate("document.querySelector('[data-slide=training] .single-step').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
  await waitFor("Number(document.querySelector('[data-slide=training] .imagesused .number').textContent) > 0");
  assert.equal(await evaluate(`(() => {
    const panel = document.querySelector('[data-slide=training] .inputspace').getBoundingClientRect();
    const content = document.querySelector('[data-slide=training] .inputspace .visible').getBoundingClientRect();
    return Math.abs(content.top + content.height / 2 - panel.top - panel.height / 2) < 1;
  })()`), true, 'Training preview is not centered');
  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await evaluate("document.querySelector('.main').scrollTop = 0");
  await send('Input.synthesizeScrollGesture', {
    x: 312, y: 300, yDistance: -240, gestureSourceType: 'touch',
  });
  await waitFor("document.querySelector('.main').scrollTop > 0");
  console.log(`Passed ${checks} layout checks across seven screens, six languages, and ${sizes.length} viewports; drawing, language switching, resizing, and training work.`);
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (chrome && chrome.exitCode === null) {
    chrome.kill();
    await new Promise(resolve => chrome.once('exit', resolve));
  }
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
});
