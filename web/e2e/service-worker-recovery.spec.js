import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';

test('offline navigation uses the newest workspace shell loaded online', async ({ page, context }) => {
  const worker = await readFile(new URL('../public/sw.js', import.meta.url));
  let release = 'First release';
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(worker);
    }
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return res.end(`<!doctype html><h1>${release}</h1><script>navigator.serviceWorker.register('/sw.js')</script>`);
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  try {
    await page.goto(origin);
    await expect(page.getByRole('heading', { name: 'First release' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    release = 'Second release';
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Second release' })).toBeVisible();

    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Second release' })).toBeVisible();
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
});
