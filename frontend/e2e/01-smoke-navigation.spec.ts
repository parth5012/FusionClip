import { test, expect, API_BASE } from './fixtures';

/**
 * Suite 1 — Smoke & Navigation Tests
 *
 * Validates that the full-stack Docker Compose environment is healthy
 * and the frontend loads correctly with all navigation working.
 */
test.describe('Smoke & Navigation', () => {
  test('backend health check returns green status', async ({ request }) => {
    const res = await request.get(`${API_BASE}/`);
    expect(res.ok()).toBeTruthy();

    const body = await res.json();
    expect(body.app).toBe('FusionClip API Portal');
    expect(body.status).toBe('Green');
    expect(body.database).toContain('pgvector');
    expect(body.storage).toContain('MinIO');
  });

  test('frontend loads and displays FusionClip branding', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/FusionClip/i);

    // Sidebar brand should be visible
    await expect(page.locator('aside')).toContainText('FusionClip');
  });

  test('sidebar navigation cycles through all tabs', async ({ page }) => {
    await page.goto('/');

    const tabs = [
      { label: 'Media Library', content: 'Local S3 Filemanager' },
      { label: 'Catalog Search', content: 'Catalog' },
      { label: 'Generative AI', content: 'Generation' },
      { label: 'Media Players', content: 'Player' },
      { label: 'Configuration', content: 'System Integration Configuration' },
      { label: 'Task Queue', content: 'Task Queue' },
    ];

    for (const tab of tabs) {
      await page.getByText(tab.label, { exact: false }).first().click();
      await page.waitForTimeout(400);
      // getByRole('main') - the old `main, [class*="flex-1"]` matched 3 elements
      // (nav, layout div, main) and failed strict mode.
      await expect(page.getByRole('main')).toContainText(tab.content, {
        timeout: 5000,
      });
    }
  });

  test('sidebar toggle hides and reveals navigation', async ({ page }) => {
    // The toggle only has a visible effect below the md breakpoint: on desktop
    // the aside is pinned with md:translate-x-0 and overlays the header button.
    await page.setViewportSize({ width: 480, height: 800 });
    await page.goto('/');
    const sidebar = page.locator('aside');
    await expect(sidebar).toBeVisible();

    // The reliable toggle below md is the floating button (the header button
    // sits under the open aside). The aside hides via transform, not
    // display:none, so assert the class instead of toBeHidden().
    const toggle = page.locator('button[aria-label="Toggle Sidebar"]');
    await toggle.click();
    await page.waitForTimeout(400);
    await expect(sidebar).toHaveClass(/-translate-x-full/);

    // Re-toggle to show
    await toggle.click();
    await page.waitForTimeout(400);
    await expect(sidebar).not.toHaveClass(/-translate-x-full/);
  });

  test('header shows infrastructure status badges', async ({ page }) => {
    await page.goto('/');
    const header = page.locator('header');

    // Should show Postgres, MinIO S3, Queue badges (Header.tsx labels)
    await expect(header).toContainText('Postgres', { timeout: 5000 });
    await expect(header).toContainText('MinIO S3', { timeout: 5000 });
    await expect(header).toContainText('Queue', { timeout: 5000 });
  });
});
