import { test, expect } from '@playwright/test';

/**
 * Round 4 comparison honesty, media player state integrity, and tunnel intent
 * preservation (PR 4B).
 */

test.describe('Round 4: BeforeAfterModal, CompareSlider, PlayersPanel & SettingsPanel', () => {
  test('BeforeAfterModal clips without squishing the before image across divider movement and exposes role=dialog', async ({ page }) => {
    const svgBefore = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="red"/></svg>')}`;
    const svgAfter = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="blue"/></svg>')}`;

    await page.route('**/api/media**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 501,
            title: 'Honest Compare Item',
            file_path: 'honest.png',
            content_type: 'image/png',
            size: 100,
            url: svgAfter,
            source_url: svgBefore,
            created_at: '2026-01-01T00:00:00Z',
            tags: [],
            derivatives: [{ id: 502, file_path: 'honest_up.png', derivative_type: 'upscale', url: svgAfter }],
          },
        ]),
      }),
    );

    await page.goto('/', { timeout: 60000 });
    await page.getByRole('button', { name: /Catalog Search/i }).click();
    const compareBtn = page.getByRole('button', { name: /Compare/i }).first();
    await expect(compareBtn).toBeVisible();
    await compareBtn.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Move divider left with ArrowLeft so clipPath changes from 50% -> ~25-40%
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('ArrowLeft');
    }

    const beforeImg = dialog.locator('img[alt="Original"]');
    const afterImg = dialog.locator('img[alt="Upscaled"]');
    const beforeBox = await beforeImg.boundingBox();
    const afterBox = await afterImg.boundingBox();
    expect(beforeBox && afterBox).toBeTruthy();
    expect(Math.abs(beforeBox!.width - afterBox!.width)).toBeLessThan(2);

    const clipPath = await beforeImg.locator('..').evaluate((el) => getComputedStyle(el).clipPath);
    expect(clipPath).toContain('inset');
    expect(clipPath).not.toContain('50%');
  });

  test('Upscale CompareSlider removes artificial blur on before image', async ({ page }) => {
    const svg = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="green"/></svg>')}`;
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: [{ name: 'sharp.png', path: 'sharp.png', size: 100, url: svg, last_modified: new Date().toISOString() }],
          directories: [],
        }),
      }),
    );
    await page.route('**/api/upscale', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'up-r4-1', status: 'PROCESSING', progress: 0 }) }),
    );
    await page.route('**/api/upscale/status/up-r4-1', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'up-r4-1', status: 'COMPLETED', progress: 100, result_url: svg }) }),
    );

    await page.goto('/', { timeout: 60000 });
    await page.getByRole('button', { name: /Upscale Studio/i }).click();
    await page.locator('select').filter({ hasText: 'sharp.png' }).selectOption('sharp.png');
    await page.getByRole('button', { name: /Upscale Now/i }).click();

    const beforeImg = page.locator('img[alt="Before upscale"]');
    await expect(beforeImg).toBeVisible({ timeout: 10000 });
    const filter = await beforeImg.evaluate((el) => getComputedStyle(el).filter);
    expect(filter).toBe('none');
  });

  test('PlayersPanel syncs play to ended events and clears stale genVideo on library switch', async ({ page }) => {
    await page.route('**/api/media**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 801, title: 'Lib Clip', file_path: 'lib.mp4', content_type: 'video/mp4', size: 100, url: 'http://127.0.0.1:9/lib.mp4', created_at: '2026-01-01T00:00:00Z', tags: [] },
        ]),
      }),
    );
    await page.route('**/api/media/801/subtitles**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/generate/video**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'gv-r4-1' }) }),
    );
    await page.route('**/api/tasks/status/gv-r4-1', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'SUCCESS',
          progress: 100,
          result: { filename: 'gen-clip.mp4', url: 'http://127.0.0.1:9/gen-clip.mp4', fps: 24 },
        }),
      }),
    );

    await page.goto('/', { timeout: 60000 });
    await page.getByRole('button', { name: /Media Players/i }).click();
    const video = page.locator('video').first();
    await expect(video).toBeVisible();

    // Non-vacuous: enter playing state via native `play`, verify `Pause` appears, THEN `ended` resets to `Play`
    await video.evaluate((v) => v.dispatchEvent(new Event('play')));
    await expect(page.getByRole('button', { name: /^Pause$/i }).first()).toBeVisible();
    await video.evaluate((v) => v.dispatchEvent(new Event('ended')));
    await expect(page.getByRole('button', { name: /^Play$/i }).first()).toBeVisible();

    // Generate a video to seed genVideo, then verify switching library video clears Now playing
    await page.getByRole('button', { name: /Generative AI/i }).click();
    await page.getByRole('button', { name: /SVD Image-to-Video/i }).click();
    await page.locator('input[placeholder*="frame" i], input[type="text"]').first().fill('seed.png');
    await page.getByRole('button', { name: /Trigger Generation/i }).click();
    await expect(page.getByText(/gen-clip\.mp4|COMPLETED/i).first()).toBeVisible({ timeout: 10000 });

    await page.getByRole('button', { name: /Media Players/i }).click();
    const libSelect = page.locator('select').filter({ hasText: 'Lib Clip' });
    await libSelect.selectOption('801');
    await expect(page.getByText(/Now playing:.*gen-clip\.mp4/i)).toHaveCount(0);
  });

  test('SettingsPanel Save Endpoint preserves server-persisted running intent without flipping live offline UI', async ({ page }) => {
    let postedStatus = '';
    await page.route('**/api/settings', (route) => {
      if (new URL(route.request().url()).pathname !== '/api/settings') return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ colab_tunnel_url: 'https://old.trycloudflare.com', colab_tunnel_status: 'running' }),
      });
    });
    await page.route('**/api/colab/metrics**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'disconnected', metrics: null }) }),
    );
    await page.route('**/api/colab/tunnel**', (route) => {
      if (route.request().method() === 'POST') {
        const u = new URL(route.request().url());
        postedStatus = u.searchParams.get('status') || '';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ url: u.searchParams.get('url') || '', status: postedStatus }),
        });
      }
      return route.continue();
    });

    await page.goto('/', { timeout: 60000 });
    await page.getByRole('button', { name: /Configuration/i }).click();
    const urlInput = page.locator('input[type="url"], input[placeholder*="trycloudflare" i]').first();
    await urlInput.fill('https://updated.trycloudflare.com');
    await page.getByRole('button', { name: /Save Endpoint/i }).click();
    await expect.poll(() => postedStatus).toBe('running');
  });
});
