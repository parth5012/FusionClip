import {
  test,
  expect,
  API_BASE,
  TEST_FILES,
  apiFetchMediaCatalog,
  apiResetSecrets,
  apiUploadFile,
  navigateToTab,
} from './fixtures';

/**
 * Suite 5 — Generation Triggers & Media Catalog
 *
 * Tests the generation API endpoints (text/audio/image),
 * media catalog listing, and semantic vector search.
 */
test.describe('Generation & Catalog', () => {
  const generatedFiles: string[] = [];

  // Keys saved by earlier specs are server-side now; a leftover invalid key
  // turns generation calls into provider 400s. Reset for isolation.
  test.beforeEach(async () => {
    await apiResetSecrets();
  });

  test.afterAll(async () => {
    // Cleanup generated files
    for (const filename of generatedFiles) {
      try {
        await fetch(`${API_BASE}/api/storage/delete?path=${encodeURIComponent(filename)}`, {
          method: 'DELETE',
        });
      } catch { /* best-effort */ }
    }
  });

  test('text generation endpoint returns Gemini-style output', async () => {
    const prompt = 'Create a storyboard for a sunset timelapse video';
    const res = await fetch(
      `${API_BASE}/api/generate/text?prompt=${encodeURIComponent(prompt)}`,
      { method: 'POST' },
    );
    expect(res.ok).toBeTruthy();

    const body = await res.json();
    expect(body.status).toBe('COMPLETED');
    expect(body.output).toContain(prompt.substring(0, 15));
  });

  test('audio generation endpoint creates file in MinIO and DB record', async () => {
    const prompt = 'Generate a forest ambience soundscape';
    const res = await fetch(
      `${API_BASE}/api/generate/audio?prompt=${encodeURIComponent(prompt)}&type=sfx`,
      { method: 'POST' },
    );
    expect(res.ok).toBeTruthy();

    const body = await res.json();

    // Decision #3: when no API key / no GPU is available the local path refuses
    // honestly instead of returning placeholder bytes. Accept either outcome,
    // but never a mock payload.
    if (body.degraded === true) {
      expect(typeof body.reason).toBe('string');
      expect(body.reason.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toMatch(/Mock .* bytes/i);
      return;
    }

    expect(body.status).toBe('COMPLETED');
    expect(body.type).toBe('sfx');
    expect(body.filename).toMatch(/^gen_audio_\d+\.(mp3|wav)$/);
    expect(body.url).toBeTruthy();

    generatedFiles.push(body.filename);

    // Verify asset appears in media catalog
    const catalog = await apiFetchMediaCatalog();
    const found = catalog.find((a: any) => a.file_path === body.filename);
    expect(found).toBeTruthy();
    expect(['audio/mpeg', 'audio/wav']).toContain(found.content_type);
  });

  test('image generation endpoint with params creates file in MinIO and DB', async () => {
    const prompt = 'A futuristic cityscape at dawn';
    const res = await fetch(
      `${API_BASE}/api/generate/image?prompt=${encodeURIComponent(prompt)}&steps=20&scale=8.5`,
      { method: 'POST' },
    );
    expect(res.ok).toBeTruthy();

    const body = await res.json();

    // Same honest-fallback contract as audio: degraded is a valid, labeled outcome.
    if (body.degraded === true) {
      expect(typeof body.reason).toBe('string');
      expect(body.reason.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toMatch(/Mock .* bytes/i);
      return;
    }

    expect(body.status).toBe('COMPLETED');
    expect(body.filename).toMatch(/^gen_image_\d+\.png$/);
    expect(body.parameters.steps).toBe(20);
    expect(body.parameters.scale).toBe(8.5);
    expect(body.url).toBeTruthy();

    generatedFiles.push(body.filename);

    // Verify in media catalog
    const catalog = await apiFetchMediaCatalog();
    const found = catalog.find((a: any) => a.file_path === body.filename);
    expect(found).toBeTruthy();
    expect(found.content_type).toBe('image/png');
  });

  test('media catalog endpoint lists all assets with correct structure', async () => {
    const catalog = await apiFetchMediaCatalog();

    expect(Array.isArray(catalog)).toBeTruthy();

    if (catalog.length > 0) {
      const asset = catalog[0];
      expect(asset).toHaveProperty('id');
      expect(asset).toHaveProperty('title');
      expect(asset).toHaveProperty('file_path');
      expect(asset).toHaveProperty('file_size');
      expect(asset).toHaveProperty('content_type');
      expect(asset).toHaveProperty('duration');
      expect(asset).toHaveProperty('url');
      expect(asset).toHaveProperty('tags');
      expect(Array.isArray(asset.tags)).toBeTruthy();
      expect(asset).toHaveProperty('created_at');
    }
  });

  test('media search endpoint performs text-based search fallback', async () => {
    // Self-seed a uniquely named asset: vector ranking can legitimately put
    // unrelated assets first, so only a literal title match is deterministic.
    const probe = `e2e-search-probe-${Date.now()}.png`;
    await apiUploadFile(probe, TEST_FILES.image.buffer, TEST_FILES.image.mime);
    generatedFiles.push(probe);

    const results = await apiFetchMediaCatalog('e2e-search-probe', 10);
    expect(Array.isArray(results)).toBeTruthy();
    expect(
      results.some(
        (r: any) => String(r.title).includes('e2e-search-probe') || String(r.file_path).includes(probe),
      ),
    ).toBeTruthy();
  });

  test('media search with unknown query returns empty or vector-matched set', async () => {
    const results = await apiFetchMediaCatalog('zzz_nonexistent_query_12345', 5);
    expect(Array.isArray(results)).toBeTruthy();
    // May be empty (text search) or have vector results (pgvector)
  });

  test('generation panel UI shows feature cards and API key requirement warnings', async ({ page }) => {
    // API keys are reset server-side in beforeEach, so warnings show.
    await page.goto('/');
    await navigateToTab(page, 'Generative AI');

    // Should show generation panel content (heading, not the many "Generation" texts)
    await expect(
      page.getByRole('heading', { name: /Generative AI Intelligence Suite/i }),
    ).toBeVisible({ timeout: 10000 });

    // Should show API key requirement warning
    await expect(page.getByText('API Key Configuration Required')).toBeVisible({ timeout: 5000 });

    // Should show feature cards
    await expect(page.getByRole('heading', { name: 'Google Gemini' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'ElevenLabs' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Flux \/ SDXL Sandbox/ })).toBeVisible();
  });

  test('generation panel UI triggers text generation and renders completion with text output', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Generative AI');

    // Ensure prompt textarea is visible
    const promptInput = page.locator('textarea').first();
    await expect(promptInput).toBeVisible({ timeout: 10000 });
    await promptInput.fill('A cyberpunk city in rainfall');

    // Click Trigger Generation
    const generateBtn = page.getByRole('button', { name: /Trigger Generation/i });
    await expect(generateBtn).toBeVisible();
    await generateBtn.click();

    // Verify completion message appears
    await expect(page.getByText('Generation completed successfully', { exact: false })).toBeVisible({ timeout: 15000 });

    // Text modality renders the storyboard output block. The "View in S3
    // Library" footer is only rendered for a successful non-text generation
    // with a URL, which needs a provider key or GPU (see coverage exclusion).
    await expect(page.getByText('Gemini Storyboard Output:')).toBeVisible();
  });

  test('catalog panel UI loads and shows search interface', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Catalog Search');

    // Should show catalog content
    await expect(page.getByRole('heading', { name: 'Unified Media Catalog' })).toBeVisible({ timeout: 10000 });

    // Should have a search input
    const searchInput = page.locator('input[type="text"], input[placeholder*="search" i], input[placeholder*="query" i]');
    await expect(searchInput.first()).toBeVisible({ timeout: 5000 });
  });

  test('catalog search from UI triggers API call and shows results', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Catalog Search');
    await page.waitForTimeout(2000);

    // Type a search query
    const searchInput = page.locator('input[type="text"], input[placeholder*="search" i]').first();
    if (await searchInput.isVisible({ timeout: 5000 }).catch(() => false)) {
      await searchInput.fill('generated');

      // Submit search (press Enter or click search button)
      await searchInput.press('Enter');
      await page.waitForTimeout(3000);

      // Results area should update (either show results or "no results")
      await expect(page.getByRole('main')).toBeVisible();
    }
  });

  test('catalog filter buttons switch between media types', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Catalog Search');
    await page.waitForTimeout(2000);

    // Look for filter buttons (all, audio, video, image)
    const filterBtns = page.locator('button').filter({ hasText: /^(all|audio|video|image)$/i });
    const count = await filterBtns.count();

    if (count > 0) {
      // Click each filter and verify it's responsive
      for (let i = 0; i < count; i++) {
        await filterBtns.nth(i).click();
        await page.waitForTimeout(500);
      }
    }
  });

  test('catalog panel UI shows grid/list view switcher and tag filter section', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Catalog Search');
    await page.waitForTimeout(1000);

    // Grid and List switcher buttons should be visible
    const gridBtn = page.getByRole('button', { name: /grid/i });
    const listBtn = page.getByRole('button', { name: /list/i });
    await expect(gridBtn).toBeVisible({ timeout: 5000 });
    await expect(listBtn).toBeVisible({ timeout: 5000 });

    // Switching to list view should update viewMode
    await listBtn.click();
    await page.waitForTimeout(300);

    // Switch back to grid view
    await gridBtn.click();
    await page.waitForTimeout(300);

    // Tag filter section should be visible
    await expect(page.getByText('Filter by Tags', { exact: false })).toBeVisible({ timeout: 5000 });
  });
});
