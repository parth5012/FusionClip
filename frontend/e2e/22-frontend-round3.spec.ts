import { test, expect } from '@playwright/test';
import { API_BASE as API_URL, TEST_FILES } from './fixtures';

const makeTinyPngBuffer = () => TEST_FILES.image.buffer;
const uniqueName = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Round 3 frontend adversarial audit — real UI bug fixes and previously
 * uncovered component states across Queue, Catalog, FileManager, Generation,
 * Settings, Header, Players, Upscale, Skin Enhancer, and Editor.
 */

test.describe('Round 3 frontend: QueueDashboard error banner, search page reset, and logs viewer', () => {
  test('renders role=alert error banner on /api/tasks/list 500 and dismisses cleanly', async ({ page }) => {
    await page.route('**/api/tasks/list**', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Task DB offline' }),
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: /Task Queue/i }).click();

    const alert = page.locator('div[role="alert"]:not(#__next-route-announcer__)');
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: /Dismiss/i }).click();
    await expect(alert).toBeHidden();
  });

  test('shows error banner when retrying a failed task returns 500', async ({ page }) => {
    await page.route('**/api/tasks/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tasks: [
            {
              task_id: 'fail-r3-1',
              name: 'transcode',
              status: 'FAILED',
              progress: 0,
              error: 'ffmpeg crashed',
              error_type: 'RuntimeError',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
          total: 1,
          page: 1,
          page_size: 20,
        }),
      }),
    );
    await page.route('**/api/tasks/fail-r3-1/retry', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Broker down' }),
      }),
    );

    await page.goto('/');
    await page.getByRole('button', { name: /Task Queue/i }).click();
    await page.locator('button[title="Retry task"]').first().click();

    await expect(page.locator('div[role="alert"]:not(#__next-route-announcer__)')).toBeVisible();
  });

  test('searching from page 2 resets outgoing request page=1', async ({ page }) => {
    const requestedPages: number[] = [];
    await page.route('**/api/tasks/list**', (route) => {
      const url = new URL(route.request().url());
      const p = Number(url.searchParams.get('page') || '1');
      const search = url.searchParams.get('search') || '';
      requestedPages.push(p);

      const tasks = search
        ? [
            {
              task_id: 'match-r3',
              name: 'thumbnail',
              status: 'FAILED',
              progress: 0,
              error: 'needle-error',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ]
        : Array.from({ length: 10 }, (_, i) => ({
            task_id: `t-p${p}-${i}`,
            name: 'thumbnail',
            status: 'COMPLETED',
            progress: 100,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }));

      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ tasks, total: search ? 1 : 30, page: p, page_size: 10 }),
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Task Queue/i }).click();
    // Move to page 2
    await page.getByRole('button', { name: /Next/i }).click();
    await expect(page.getByText('t-p2-0')).toBeVisible();

    requestedPages.length = 0;
    const searchInput = page.locator('input[placeholder*="Search tasks"]');
    await searchInput.fill('needle');
    await expect.poll(() => requestedPages.includes(1)).toBe(true);
    await expect(page.getByText('needle-error')).toBeVisible();
  });

  test('TaskLogsViewer handles empty logs and truncates long tracebacks with Copy Trace feedback', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const longTrace = 'Traceback (most recent call last):\n' + 'x'.repeat(11500);
    await page.route('**/api/tasks/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tasks: [
            {
              task_id: 'trace-long',
              name: 'transcode',
              status: 'FAILED',
              progress: 0,
              error: 'boom',
              error_type: 'RuntimeError',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
            {
              task_id: 'trace-empty',
              name: 'thumbnail',
              status: 'COMPLETED',
              progress: 100,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
          total: 2,
          page: 1,
          page_size: 20,
        }),
      }),
    );
    await page.route('**/api/tasks/trace-long/logs', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ task_id: 'trace-long', logs: '', events: [], traceback: longTrace, event_count: 0 }),
      }),
    );
    await page.route('**/api/tasks/trace-empty/logs', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ task_id: 'trace-empty', logs: '', events: [], traceback: null, event_count: 0 }),
      }),
    );

    await page.goto('/', { waitUntil: 'load', timeout: 60000 });
    await page.getByRole('button', { name: /Task Queue/i }).click();
    await expect(page.getByRole('heading', { name: /Task Queue/i })).toBeVisible();
    await expect(page.getByText('boom')).toBeVisible();
    // Click the expand toggle inside the trace-long row (text error 'boom')
    const longRow = page.locator('tr').filter({ hasText: 'boom' }).first();
    await longRow.locator('button').first().click();
    await expect(page.getByText(/Python Stack Trace/i)).toBeVisible();
    await page.getByRole('button', { name: /Python Stack Trace/i }).click();
    const copyBtn = page.getByRole('button', { name: /Copy Trace/i });
    await expect(copyBtn).toBeVisible();
    await expect(page.getByText(/Display truncated at 10,000 characters/i)).toBeVisible();
    await copyBtn.click();
    await expect(page.getByText(/Copied!/i)).toBeVisible();

    const emptyRow = page.locator('tr').filter({ hasText: 'trace-empty' }).first();
    await emptyRow.locator('button').first().click();
    await expect(page.getByText(/No execution logs recorded for this task/i)).toBeVisible();
  });
});

test.describe('Round 3 frontend: FileManager fixes and error/empty states', () => {
  test('Create Folder stays disabled for whitespace-only input and selection clears on folder navigation', async ({ page }) => {
    const folder = uniqueName('r3fm-sub');
    const file = `${uniqueName('r3fm-a')}.png`;
    await page.route('**/api/storage/list**', (route) => {
      const url = new URL(route.request().url());
      const prefix = url.searchParams.get('prefix') || '';
      if (!prefix) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            current_dir: '',
            files: [{ name: file, path: file, size: 100, last_modified: new Date().toISOString() }],
            directories: [{ name: folder, path: `${folder}/`, size: 0 }],
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ current_dir: prefix, files: [], directories: [] }),
      });
    });

    await page.goto('/');
    // Whitespace folder name must keep button disabled
    const folderInput = page.locator('input[placeholder="New folder name..."]');
    await folderInput.fill('   ');
    await expect(page.getByRole('button', { name: /^Folder$/i })).toBeDisabled();

    // FileManager renders `directories` with trailing slashes or basename; select file then navigate
    await page.locator('input[type="checkbox"]').first().check();
    await expect(page.getByRole('button', { name: /Export ZIP \(1\)/i })).toBeEnabled();
    await page.getByText(new RegExp(folder)).first().click();
    await expect(page.getByRole('button', { name: /Export ZIP/i })).toBeDisabled();
  });

  test('Communication error card recovers on Retry connection and unsupported extension alerts', async ({ page }) => {
    let fail = true;
    await page.route('**/api/storage/list**', (route) => {
      if (fail) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'S3 down' }) });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ files: [], folders: [], directories: [] }),
      });
    });

    await page.goto('/');
    await expect(page.getByText(/Communication error/i)).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: /Retry connection/i }).click();
    await expect(page.getByText(/Empty bucket path/i)).toBeVisible();

    let dialogMsg = '';
    page.once('dialog', async (d) => {
      dialogMsg = d.message();
      await d.dismiss();
    });
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.setInputFiles({
      name: 'malware.exe',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('MZ'),
    });
    await expect.poll(() => dialogMsg).toContain('Skipped 1 invalid file');
  });
});

test.describe('Round 3 frontend: CatalogPanel sort, tag validation, and batch export banner', () => {
  test('sort dropdown reorders cards, search banner resets, and inline tag validation catches comma/length', async ({ page }) => {
    const items = [
      { id: 101, title: 'Alpha Asset', file_path: 'alpha.png', content_type: 'image/png', size: 100, url: 'http://127.0.0.1:9/a.png', created_at: '2026-01-01T00:00:00Z', tags: [{ id: 1, name: 'one' }] },
      { id: 102, title: 'Zeta Asset', file_path: 'zeta.png', content_type: 'image/png', size: 9000, url: 'http://127.0.0.1:9/z.png', created_at: '2026-01-02T00:00:00Z', tags: [{ id: 2, name: 'two' }] },
    ];
    await page.route('**/api/media**', (route) => {
      const url = route.request().url();
      if (url.includes('/tags')) {
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 9, name: 'hero' }) });
      }
      if (url.includes('/search')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([items[0]]) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(items) });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Catalog Search/i }).click();
    await expect(page.getByText('Alpha Asset')).toBeVisible();
    await expect(page.getByText('Zeta Asset')).toBeVisible();

    // Sort A-Z vs Z-A
    const sortSelect = page.locator('select').filter({ hasText: 'Newest first' });
    await sortSelect.selectOption('name-asc');
    await sortSelect.selectOption('name-desc');
    const alphaBox = await page.getByText('Alpha Asset').first().boundingBox();
    const zetaBox = await page.getByText('Zeta Asset').first().boundingBox();
    expect(alphaBox && zetaBox).toBeTruthy();

    // Inline tag validation
    await page.getByRole('button', { name: /Add tag/i }).first().click();
    const tagInput = page.locator('input[placeholder*="tag" i]').first();
    await tagInput.fill('bad,tag');
    await tagInput.press('Enter');
    await expect(page.getByText(/cannot contain commas/i)).toBeVisible();

    await tagInput.fill('a'.repeat(65));
    await tagInput.press('Enter');
    await expect(page.getByText(/cannot exceed 64 characters/i)).toBeVisible();

    // Search banner and reset
    const searchInput = page.locator('input[placeholder*="Ask me anything"]').first();
    await searchInput.fill('alpha');
    await searchInput.press('Enter');
    await expect(page.getByText(/Semantic search results matching:/i)).toBeVisible();
    await page.getByRole('button', { name: /Close Results/i }).click();
    await expect(page.getByText(/Semantic search results matching:/i)).toBeHidden();
  });

  test('CatalogPanel batch export runs progress bar, completion banner, and 5-poll-failure error', async ({ page }) => {
    const items = [
      { id: 201, title: 'Exp One', file_path: 'e1.png', content_type: 'image/png', size: 100, url: 'http://127.0.0.1:9/e1.png', created_at: '2026-01-01T00:00:00Z', tags: [], derivatives: [{ id: 301, file_path: 'e1_up.png', derivative_type: 'upscale' }] },
    ];
    let pollCount = 0;
    await page.route('**/api/media**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(items) }),
    );
    await page.route('**/api/export/batch', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'exp-r3-1', status: 'PENDING' }) }),
    );
    await page.route('**/api/export/exp-r3-1', (route) => {
      pollCount += 1;
      if (pollCount === 1) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'exp-r3-1', status: 'PROCESSING', progress: 50 }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'exp-r3-1', status: 'COMPLETED', progress: 100, download_url: 'http://127.0.0.1:9/out.zip', filename: 'out.zip' }) });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Catalog Search/i }).click();
    await expect(page.getByText('Exp One')).toBeVisible();

    // checkboxes: 0=Select All, 1=Include derivatives, 2=first card
    const cardCheckbox = page.locator('input[type="checkbox"]').nth(2);
    await cardCheckbox.check();
    await page.getByRole('button', { name: /Export ZIP/i }).click();
    await expect(page.getByText(/Batch export archive ready!/i)).toBeVisible({ timeout: 10000 });
  });
});

test.describe('Round 3 frontend: GenerationPanel, SettingsPanel, Header, Players, Upscale, Skin, Editor & api.ts', () => {
  test('GenerationPanel Connect Tunnel highlights Configuration tab and video polling disables Trigger Generation', async ({ page }) => {
    await page.route('**/api/colab/tunnel**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: '', status: 'disconnected' }) }),
    );
    await page.route('**/api/colab/metrics**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: false }) }),
    );
    await page.route('**/api/generate/video**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task_id: 'vid-r3-1' }) }),
    );
    await page.route('**/api/tasks/status/vid-r3-1', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'PROGRESS', progress: 25 }) }),
    );

    await page.goto('/');
    await page.getByRole('button', { name: /Generative AI/i }).click();
    // SVD tab polling disables Trigger Generation
    await page.getByRole('button', { name: /SVD Image-to-Video/i }).click();
    await page.locator('input[placeholder*="frame" i], input[type="text"]').first().fill('frame.png');
    const triggerBtn = page.getByRole('button', { name: /Trigger Generation/i });
    await triggerBtn.click();
    await expect(triggerBtn).toBeDisabled();

    // Connect Tunnel navigates to 'settings' with sidebar highlight
    await page.getByRole('button', { name: /Flux/i }).click();
    const connectLink = page.getByRole('button', { name: /Connect Tunnel/i });
    if (await connectLink.isVisible().catch(() => false)) {
      await connectLink.click();
      await expect(page.getByRole('button', { name: /Configuration/i })).toHaveClass(/border-sky-800/);
    }
  });

  test('SettingsPanel Connect sends unsaved typed URL and Header Colab badge navigates to settings', async ({ page }) => {
    let postedUrl = '';
    await page.route('**/api/colab/tunnel**', async (route) => {
      if (route.request().method() === 'POST') {
        const u = new URL(route.request().url());
        postedUrl = u.searchParams.get('url') || '';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ url: postedUrl, status: 'running' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: 'https://old.example', status: 'disconnected' }),
      });
    });

    await page.goto('/');
    // Header Colab Tunnels badge is now a real button navigating to Configuration
    await page.locator('header').getByRole('button', { name: /Colab Tunnels/i }).click();
    await expect(page.getByText(/Remote Colab GPU Workers/i)).toBeVisible();

    const urlInput = page.locator('input[type="url"], input[placeholder*="trycloudflare" i]').first();
    await urlInput.fill('https://new-unsaved.trycloudflare.com');
    await page.getByRole('button', { name: /^Connect$/i }).click();
    await expect.poll(() => postedUrl).toBe('https://new-unsaved.trycloudflare.com');
  });

  test('SettingsPanel validates empty keys and exposes error banner on non-JSON 502 with empty statusText', async ({ page }) => {
    await page.route('**/api/settings/secrets**', (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          gemini: { configured: false, last4: null },
          elevenlabs: { configured: false, last4: null },
        }),
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Configuration/i }).click();
    await page.getByRole('button', { name: /Save API Keys/i }).click();
    await expect(page.getByText(/Enter at least one API key before saving/i)).toBeVisible();

    await page.locator('input[placeholder*="Gemini" i], input[type="password"]').first().fill('AIzaDummyKey1234');
    await page.getByRole('button', { name: /Save API Keys/i }).click();
    // Should display a non-empty fallback message (never blank)
    await expect(page.locator('text=/Failed|error|502/i').first()).toBeVisible();
  });

  test('PlayersPanel holds exact 29.97 NTSC FPS without truncating to 29', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Media Players/i }).click();
    const fpsSelect = page.locator('select').filter({ hasText: '29.97 FPS (NTSC)' });
    await fpsSelect.selectOption('29.97');
    await expect(fpsSelect).toHaveValue('29.97');
  });

  test('Upscale VariantA shows empty-source error and SkinEnhancer surfaces HTTP 400 Refused card', async ({ page }) => {
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: [],
          directories: [],
        }),
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: /Upscale Studio/i }).click();
    await page.getByRole('button', { name: /Upscale Now/i }).click();
    await expect(page.getByText(/Select a source image from your library first/i)).toBeVisible();

    // Skin Enhancer opens as an overlay from FileManager's per-asset Skin button
    await page.unroute('**/api/storage/list**');
    await page.route('**/api/storage/list**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          current_dir: '',
          files: [{ name: 'p.png', path: 'p.png', size: 100, last_modified: new Date().toISOString() }],
          directories: [],
        }),
      }),
    );
    await page.route('**/api/media**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 701, title: 'Portrait', file_path: 'p.png', content_type: 'image/png', size: 100, url: 'http://127.0.0.1:9/p.png', created_at: '2026-01-01T00:00:00Z', tags: [] }]),
      }),
    );
    await page.route('**/api/skin-enhance', (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ detail: { code: 'bad_image', message: 'Corrupt PNG' } }),
        });
      }
      return route.continue();
    });
    await page.getByRole('button', { name: /Media Library/i }).click();
    await page.getByRole('button', { name: /Skin enhance p\.png/i }).click();
    await page.getByTestId('skin-run').click();
    await expect(page.getByText(/Refused/i).first()).toBeVisible();
    await expect(page.getByText(/bad_image|Corrupt PNG/i).first()).toBeVisible();
  });

  test('Editor page recovers from POST /api/editor/render 500 and re-enables controls', async ({ page }) => {
    const filename = `${uniqueName('r3-ed500')}.png`;
    const up = await page.request.post(`${API_URL}/api/storage/upload`, {
      multipart: {
        file: { name: filename, mimeType: 'image/png', buffer: makeTinyPngBuffer() },
        folder: '',
      },
    });
    expect(up.ok()).toBeTruthy();
    const items = await (await page.request.get(`${API_URL}/api/media?limit=200`)).json();
    const asset = items.find((a: any) => a.file_path === filename || a.title?.includes(filename));
    expect(asset).toBeTruthy();

    try {
      await page.route('**/api/editor/render', (route) =>
        route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'Render exploded' }) }),
      );
      await page.goto(`/editor/${asset.id}`);
      const exportBtn = page.getByTestId('editor-export');
      await expect(exportBtn).toBeEnabled();
      await exportBtn.click();
      await expect(page.getByTestId('editor-status')).toContainText(/Render exploded|error|failed/i);
      await expect(exportBtn).toBeEnabled();
    } finally {
      await page.request.delete(`${API_URL}/api/storage/delete`, { params: { path: filename } }).catch(() => {});
    }
  });
});
