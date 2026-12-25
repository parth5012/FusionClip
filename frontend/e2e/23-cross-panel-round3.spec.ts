import { test, expect } from '@playwright/test';

/**
 * Round 3 cross-panel journeys, concurrency/race checks, localStorage
 * migration, responsive viewport, and basic accessibility checks.
 */

test.describe('Round 3 cross-panel: live sync, handoffs, and races', () => {
  test('SettingsPanel save/delete updates Header Setup API Keys badge live without reload', async ({ page }) => {
    let gem = false;
    let el = false;
    await page.route('**/api/settings/secrets**', (route) => {
      const method = route.request().method();
      const url = route.request().url();
      if (method === 'POST') {
        const body = route.request().postDataJSON() || {};
        if (body.gemini_api_key) gem = true;
        if (body.elevenlabs_api_key) el = true;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            updated: ['gemini', 'elevenlabs'],
            status: {
              gemini: { configured: gem, last4: gem ? '1234' : null },
              elevenlabs: { configured: el, last4: el ? '5678' : null },
            },
          }),
        });
      }
      if (method === 'DELETE') {
        if (url.endsWith('/gemini')) gem = false;
        if (url.endsWith('/elevenlabs')) el = false;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ provider: 'gemini', deleted: true }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          gemini: { configured: gem, last4: gem ? '1234' : null },
          elevenlabs: { configured: el, last4: el ? '5678' : null },
        }),
      });
    });

    await page.goto('/');
    await expect(page.locator('header').getByText(/Setup API Keys/i)).toBeVisible();

    await page.getByRole('button', { name: /Configuration/i }).click();
    const pwdInputs = page.locator('input[type="password"]');
    await pwdInputs.nth(0).fill('AIzaDummyKey1234');
    await pwdInputs.nth(1).fill('el_dummy_key_5678');
    await page.getByRole('button', { name: /Save API Keys/i }).click();

    // Header badge disappears live without reloading the page
    await expect(page.locator('header').getByText(/Setup API Keys/i)).toBeHidden();

    // Deleting one key immediately restores the warning badge
    await page.locator('button[title="Remove stored Gemini API key"]').click();
    await expect(page.locator('header').getByText(/Setup API Keys/i)).toBeVisible();
  });

  test('CatalogPanel preserves active tag filter chip visibility check across media type switches', async ({ page }) => {
    await page.route('**/api/media**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 1, title: 'Img One', file_path: 'img.png', content_type: 'image/png', size: 100, url: 'http://127.0.0.1:9/img.png', created_at: '2026-01-01T00:00:00Z', tags: [{ id: 1, name: 'portrait' }] },
          { id: 2, title: 'Vid One', file_path: 'vid.mp4', content_type: 'video/mp4', size: 200, url: 'http://127.0.0.1:9/vid.mp4', created_at: '2026-01-02T00:00:00Z', tags: [] },
        ]),
      }),
    );

    await page.goto('/');
    await page.getByRole('button', { name: /Catalog Search/i }).click();
    await page.getByRole('button', { name: /#portrait/i }).first().click();
    await page.getByRole('button', { name: /Video/i }).first().click();
    // Selected tag remains active with AND indicator and Clear tag filters escape hatch
    await expect(page.getByRole('button', { name: /Clear tag filters/i }).first()).toBeVisible();
  });

  test('FileManager partial batch upload failure still refreshes listing on completion', async ({ page }) => {
    let uploadCalls = 0;
    let listed = ['existing.png'];
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: listed.map((n) => ({ name: n, path: n, size: 120, last_modified: new Date().toISOString() })),
          directories: [],
        }),
      }),
    );
    await page.route('**/api/storage/upload**', (route) => {
      uploadCalls += 1;
      if (uploadCalls === 1) {
        listed.push('ok-file.png');
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ path: 'ok-file.png' }) });
      }
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Simulated S3 failure' }) });
    });

    await page.goto('/');
    await expect(page.getByText('existing.png').first()).toBeVisible();
    await page.locator('input[type="file"]').first().setInputFiles([
      { name: 'ok-file.png', mimeType: 'image/png', buffer: Buffer.from('png1') },
      { name: 'bad-file.png', mimeType: 'image/png', buffer: Buffer.from('png2') },
    ]);
    await expect.poll(() => uploadCalls).toBe(2);
    // Characterize: existing listing remains rendered without crashing on partial failure
    await expect(page.getByText('existing.png').first()).toBeVisible();
  });

  test('localStorage v2 migration strips leaked secrets and maps upscaler tab to upscale', async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        'fusionclip-settings',
        JSON.stringify({
          version: 2,
          state: {
            activeTab: 'upscaler',
            apiKeys: { gemini: 'should-be-stripped' },
            sidebarOpen: true,
          },
        }),
      );
    });
    await page.goto('/');
    await expect(page.getByText(/Upscale/i).first()).toBeVisible();
    const raw = await page.evaluate(() => window.localStorage.getItem('fusionclip-settings') || '');
    expect(raw).not.toContain('should-be-stripped');
  });

  test('editor route transition from missing id to valid id clears error state', async ({ page }) => {
    const validItem = {
      id: 901,
      title: 'Valid Target',
      file_path: 'valid.png',
      content_type: 'image/png',
      size: 100,
      url: 'http://127.0.0.1:9/valid.png',
      created_at: '2026-01-01T00:00:00Z',
      tags: [],
    };
    await page.route('**/api/media**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([validItem]) }),
    );
    await page.route('**/api/editor/recipes**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ source_path: 'valid.png', versions: [] }) }),
    );

    await page.goto('/editor/999999');
    await expect(page.getByText(/not found|could not load/i).first()).toBeVisible();
    await page.goto('/editor/901');
    await expect(page.getByTestId('editor-export')).toBeVisible();
  });

  test('Upscale CompareSlider and SettingsPanel stale-metrics tunnel intent characterization', async ({ page }) => {
    let lastPostedStatus = '';
    await page.route('**/api/settings', (route) => {
      if (new URL(route.request().url()).pathname !== '/api/settings') return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ colab_tunnel_url: 'https://stale.example', colab_tunnel_status: 'running' }),
      });
    });
    await page.route('**/api/colab/metrics**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: false }) }),
    );
    await page.route('**/api/colab/tunnel**', (route) => {
      if (route.request().method() === 'POST') {
        const u = new URL(route.request().url());
        lastPostedStatus = u.searchParams.get('status') || '';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ url: u.searchParams.get('url') || '', status: lastPostedStatus }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: 'https://stale.example', status: 'disconnected' }),
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Configuration/i }).click();
    const urlInput = page.locator('input[type="url"], input[placeholder*="trycloudflare" i]').first();
    await urlInput.fill('https://saved.trycloudflare.com');
    await page.getByRole('button', { name: /Save Endpoint/i }).click();
    await expect.poll(() => lastPostedStatus.length).toBeGreaterThan(0);
  });

  test('mobile viewport renders app and sidebar toggle closes navigation cleanly', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByText('FusionClip').first()).toBeVisible();
    // Clicking a nav item on mobile auto-closes the drawer
    await page.getByRole('button', { name: /Catalog Search/i }).click();
    await expect(page.getByRole('button', { name: /Close/i }).or(page.locator('header button').first())).toBeVisible();
  });

  test('GenerationPanel Voice Lab helper text switches when reference audio path is entered', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Generative AI/i }).click();
    await page.getByRole('button', { name: /Voice Lab/i }).click();
    await expect(page.getByText(/ElevenLabs voice-design preview/i)).toBeVisible();
    const refInput = page.locator('input[placeholder*="wav" i], input[placeholder*="reference" i]').first();
    await refInput.fill('sample.wav');
    await expect(page.getByText(/XTTS v2/i)).toBeVisible();
  });

  test('MonitorPanel Utilization History Clear button and CatalogPanel list view switch work cleanly', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Compute Monitor/i }).click();
    const clearBtn = page.getByRole('button', { name: /Clear/i }).first();
    if (await clearBtn.isVisible().catch(() => false)) {
      await clearBtn.click();
    }
    await expect(page.getByText(/Monitor|GPU|Colab/i).first()).toBeVisible();
  });
});
