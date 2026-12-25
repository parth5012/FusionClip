import { test, expect } from '@playwright/test';

/**
 * Round 4 resilience, race-condition guards, accessibility, and dead-code
 * verification (PR 4C).
 */

test.describe('Round 4: FileManager, QueueDashboard, CatalogPanel & Header resilience', () => {
  test('FileManager clears selection on delete and guards directory race', async ({ page }) => {
    let listFiles = ['keep.png', 'drop.png'];
    await page.route('**/api/storage/list**', async (route) => {
      const prefix = new URL(route.request().url()).searchParams.get('prefix') || '';
      if (prefix === 'slow/') {
        await new Promise((r) => setTimeout(r, 400));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            current_dir: 'slow/',
            files: [{ name: 'stale.png', path: 'slow/stale.png', size: 100, last_modified: new Date().toISOString() }],
            directories: [],
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: listFiles.map((n) => ({ name: n, path: n, size: 100, last_modified: new Date().toISOString() })),
          directories: [{ name: 'slow', path: 'slow/', size: 0 }],
        }),
      });
    });
    await page.route('**/api/storage/delete**', (route) => {
      listFiles = listFiles.filter((f) => f !== 'drop.png');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ message: 'deleted' }) });
    });

    await page.goto('/', { timeout: 60000 });
    await expect(page.getByText('drop.png').first()).toBeVisible();

    const checkboxes = page.locator('input[type="checkbox"]');
    await checkboxes.nth(2).check();
    await expect(page.getByRole('button', { name: /Export ZIP \(1\)/i })).toBeEnabled();

    page.once('dialog', (d) => d.accept());
    const dropRow = page.locator('div').filter({ hasText: 'drop.png' }).filter({ has: page.locator('button[title="Delete object"]') }).last();
    await dropRow.locator('button[title="Delete object"]').click();
    await expect(page.getByRole('button', { name: /Export ZIP/i })).toBeDisabled();

    // Slow folder then fast Root breadcrumb -> stale response must NOT overwrite Root
    await page.getByText('slow').first().click();
    await page.getByRole('button', { name: /^Root$/i }).click();
    await page.waitForTimeout(550);
    await expect(page.getByText('stale.png')).toHaveCount(0);
    await expect(page.getByText('keep.png').first()).toBeVisible();
  });

  test('FileManager partial upload failure alerts failure count and refreshes listing with succeeded file', async ({ page }) => {
    const uploadedFiles: string[] = [];
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: uploadedFiles.map((n) => ({ name: n, path: n, size: 100, last_modified: new Date().toISOString() })),
          directories: [],
        }),
      }),
    );
    await page.route('**/api/storage/upload**', (route) => {
      const body = route.request().postData() || '';
      if (body.includes('ok-r4.png')) {
        uploadedFiles.push('ok-r4.png');
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ path: 'ok-r4.png' }) });
      }
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Disk full' }) });
    });

    await page.goto('/', { timeout: 60000 });
    let dialogMsg = '';
    page.once('dialog', async (d) => {
      dialogMsg = d.message();
      await d.dismiss();
    });

    await page.locator('input[type="file"]').first().setInputFiles([
      { name: 'ok-r4.png', mimeType: 'image/png', buffer: Buffer.from('ok') },
      { name: 'fail-r4.png', mimeType: 'image/png', buffer: Buffer.from('bad') },
    ]);

    await expect.poll(() => dialogMsg).toContain('Failed to upload 1 of 2 file(s)');
    await expect(page.getByText('ok-r4.png').first()).toBeVisible();
    // Ensure internal #idx keys never leak into rendered progress text
    await expect(page.locator('text=/#\\d+/')).toHaveCount(0);
  });

  test('FileManager upscale modal exposes role=dialog and closes on Escape', async ({ page }) => {
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: [{ name: 'pic.png', path: 'pic.png', size: 100, last_modified: new Date().toISOString() }],
          directories: [],
        }),
      }),
    );

    await page.goto('/', { timeout: 60000 });
    const picRow = page.locator('div').filter({ hasText: 'pic.png' }).filter({ has: page.locator('button[title*="Magnific generative upscale"]') }).last();
    await picRow.locator('button[title*="Magnific generative upscale"]').click();
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('aria-modal', 'true');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
  });

  test('QueueDashboard drops stale search response arriving after newer query', async ({ page }) => {
    await page.route('**/api/tasks/list**', async (route) => {
      const search = new URL(route.request().url()).searchParams.get('search') || '';
      if (search === 'first') {
        await new Promise((r) => setTimeout(r, 500));
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tasks: [{ task_id: 'stale-row', name: 'thumbnail', status: 'COMPLETED', progress: 100, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }],
            total: 1,
            page: 1,
            page_size: 20,
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tasks: [{ task_id: 'fresh-row', name: 'transcode', status: 'FAILED', progress: 0, error: 'newest-match', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }],
          total: 1,
          page: 1,
          page_size: 20,
        }),
      });
    });

    await page.goto('/', { timeout: 60000 });
    await page.getByRole('button', { name: /Task Queue/i }).click();
    const input = page.locator('input[placeholder*="Search tasks"]');
    await input.fill('first');
    await page.waitForTimeout(50);
    await input.fill('second');
    await expect(page.getByText('newest-match')).toBeVisible();
    await page.waitForTimeout(600);
    await expect(page.getByText('stale-row')).toHaveCount(0);
    await expect(page.getByText('newest-match')).toBeVisible();
  });

  test('CatalogPanel keeps active selected tag chip visible when switching media type and Header has aria-label', async ({ page }) => {
    await page.route('**/api/media**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 1, title: 'Img', file_path: 'img.png', content_type: 'image/png', size: 100, url: 'http://127.0.0.1:9/img.png', created_at: '2026-01-01T00:00:00Z', tags: [{ id: 1, name: 'portrait' }] },
          { id: 2, title: 'Vid', file_path: 'vid.mp4', content_type: 'video/mp4', size: 100, url: 'http://127.0.0.1:9/vid.mp4', created_at: '2026-01-02T00:00:00Z', tags: [] },
        ]),
      }),
    );

    await page.goto('/', { timeout: 60000 });
    const menuBtn = page.getByRole('button', { name: 'Toggle sidebar' });
    await expect(menuBtn).toHaveAttribute('aria-expanded', /true|false/);

    await page.getByRole('button', { name: /Catalog Search/i }).click();
    await page.getByRole('button', { name: /#portrait/i }).first().click();
    await page.getByRole('button', { name: /Video/i }).first().click();
    await expect(page.getByRole('button', { name: /#portrait/i }).first()).toBeVisible();
  });
});
