import {
  test,
  expect,
  API_BASE,
  TEST_FILES,
  apiUploadFile,
  apiDeleteFile,
  apiFetchMediaCatalog,
  apiResetSecrets,
  navigateToTab,
} from './fixtures';

/**
 * Suite 20 — Adversarial audit (round 2).
 *
 * Round 1 claimed 171/171 situations across PRs #162-168. This suite covers
 * only situations that audit found genuinely missing from that inventory:
 * direct-API validation branches the UI specs mock around, secret-store
 * lifecycle edges, and user-visible states (editor unknown asset, catalog
 * failure, generation video tab) no earlier spec drives.
 */

const RUN = Date.now();

async function postJson(path: string, body: unknown) {
  return fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test.describe('Adversarial audit: secrets lifecycle', () => {
  test.beforeEach(async () => {
    await apiResetSecrets().catch(() => {});
  });
  test.afterAll(async () => {
    await apiResetSecrets().catch(() => {});
  });

  test('secrets lifecycle: save reports updated provider, status shows last4, delete flips configured, unknown provider 404', async () => {
    const key = `audit-gemini-key-${RUN}-wxyz`;
    const save = await postJson('/api/settings/secrets', { gemini_api_key: key });
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({ status: 'SUCCESS', updated: ['gemini'] });

    const statusRes = await fetch(`${API_BASE}/api/settings/secrets`);
    expect(statusRes.ok).toBeTruthy();
    const status = await statusRes.json();
    expect(status.gemini).toEqual({ configured: true, last4: key.slice(-4) });
    expect(status.elevenlabs.configured).toBe(false);

    // Key material must never surface through the plain settings read.
    const plain = await (await fetch(`${API_BASE}/api/settings`)).json();
    expect(JSON.stringify(plain)).not.toContain(key);
    expect(Object.keys(plain).some((k) => k.startsWith('secret.'))).toBe(false);

    const del = await fetch(`${API_BASE}/api/settings/secrets/gemini`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ status: 'SUCCESS', provider: 'gemini', deleted: true });

    const after = await (await fetch(`${API_BASE}/api/settings/secrets`)).json();
    expect(after.gemini).toEqual({ configured: false, last4: null });

    // Second delete is a no-op success, unknown provider is a 404.
    const del2 = await fetch(`${API_BASE}/api/settings/secrets/gemini`, { method: 'DELETE' });
    expect(await del2.json()).toMatchObject({ deleted: false });
    const bogus = await fetch(`${API_BASE}/api/settings/secrets/bogus-provider`, { method: 'DELETE' });
    expect(bogus.status).toBe(404);
    expect((await bogus.json()).detail).toMatch(/Unknown provider/);
  });

  test('settings API refuses secret.* keys and never persists them', async () => {
    const res = await postJson('/api/settings', { 'secret.gemini_api_key': 'audit-leak-attempt' });
    expect(res.status).toBe(400);
    expect((await res.json()).detail).toMatch(/POST \/api\/settings\/secrets/);

    const plain = await (await fetch(`${API_BASE}/api/settings`)).json();
    expect(plain['secret.gemini_api_key']).toBeUndefined();
  });

  test('secrets endpoints reject empty and blank-only key submissions with 400', async () => {
    for (const body of [{}, { gemini_api_key: '   ' }, { elevenlabs_api_key: '' }]) {
      const res = await postJson('/api/settings/secrets', body);
      expect(res.status).toBe(400);
      expect((await res.json()).detail).toMatch(/No API key values supplied/);
    }
    const status = await (await fetch(`${API_BASE}/api/settings/secrets`)).json();
    expect(status.gemini.configured).toBe(false);
    expect(status.elevenlabs.configured).toBe(false);
  });
});

test.describe('Adversarial audit: editor and skin-enhance direct API validation', () => {
  test('editor API refuses traversal paths, unknown sliders, and missing sources', async () => {
    const missingParam = await fetch(`${API_BASE}/api/editor/recipes`);
    expect(missingParam.status).toBe(422);

    const traversal = await fetch(`${API_BASE}/api/editor/recipes?source_path=${encodeURIComponent('../etc/passwd')}`);
    expect(traversal.status).toBe(400);
    expect((await traversal.json()).detail).toMatch(/Invalid source_path/);

    const unknownSlider = await postJson('/api/editor/recipe', {
      source_path: 'audit-x.png',
      recipe: { bogus_slider: 5 },
    });
    expect(unknownSlider.status).toBe(400);
    expect((await unknownSlider.json()).detail).toMatch(/Unknown recipe key/);

    // POST /api/editor/render direct-API: missing source and traversal refuse.
    const missingSource = await postJson('/api/editor/render', {
      source_path: `audit-missing-${RUN}.png`,
      recipe: { exposure: 10 },
    });
    expect(missingSource.status).toBe(400);
    expect((await missingSource.json()).detail).toMatch(/source_not_found/);

    const renderTraversal = await postJson('/api/editor/render', {
      source_path: '../x.png',
      recipe: {},
    });
    expect(renderTraversal.status).toBe(400);
    expect((await renderTraversal.json()).detail).toMatch(/Invalid source_path/);
  });

  test('skin-enhance API surface and validation refuse bad mode, preset misuse, slider overflow, video and traversal', async () => {
    const presetsRes = await fetch(`${API_BASE}/api/skin-enhance/presets`);
    expect(presetsRes.ok).toBeTruthy();
    const surface = await presetsRes.json();
    expect(surface.modes).toEqual(expect.arrayContaining(['faithful', 'creative', 'flexible']));
    expect(surface.default_mode).toBe('faithful');
    expect(Object.keys(surface.presets)).toEqual(
      expect.arrayContaining(['enhance_skin', 'improve_lighting', 'enhance_everything', 'transform_to_real', 'no_make_up']),
    );
    expect(surface.sliders.sharpen.max).toBe(100);
    expect(surface.video_supported).toBe(false);

    const cases: Array<{ body: Record<string, unknown>; pattern: RegExp }> = [
      { body: { image_path: 'x.png', mode: 'bogus' }, pattern: /Unsupported skin-enhance mode/ },
      { body: { image_path: 'x.png', mode: 'faithful', preset: 'enhance_skin' }, pattern: /only valid in flexible mode/ },
      { body: { image_path: 'x.png', mode: 'flexible', preset: 'bogus' }, pattern: /Unknown Flexible preset/ },
      { body: { image_path: 'x.png', sharpen: 999 }, pattern: /out of range/ },
      { body: { image_path: 'x.mp4' }, pattern: /video_input_not_supported/ },
      { body: { image_path: '../x.png' }, pattern: /Invalid image_path/ },
      { body: { image_path: `audit-skin-missing-${RUN}.png` }, pattern: /source_not_found/ },
    ];
    for (const { body, pattern } of cases) {
      const res = await postJson('/api/skin-enhance', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).detail).toMatch(pattern);
    }
  });
});

test.describe('Adversarial audit: upscale and generation parameter validation', () => {
  test('upscale status 404s unknown tasks and legacy dispatch refuses precision controls and bad scale', async () => {
    const unknown = await fetch(`${API_BASE}/api/upscale/status/upscale_deadbeef${RUN}`);
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).detail).toMatch(/not found/);

    const legacy = await postJson(`/api/upscale?path=${encodeURIComponent('x.png')}`, { mode: 'precision' });
    expect(legacy.status).toBe(422);
    expect((await legacy.json()).detail).toMatch(/Precision mode/);

    const badScale = await postJson('/api/upscale', { image_path: 'x.png', scale: 3 });
    expect(badScale.status).toBe(400);
    expect((await badScale.json()).detail).toMatch(/Invalid scale factor 3/);
  });

  test('generation image and audio parameter validation refuses denoising, bad scheduler, bad steps, bad type, bad duration, clone without reference', async () => {
    const imageCases: Array<{ qs: string; pattern: RegExp }> = [
      { qs: `prompt=cat&denoising_strength=0.5`, pattern: /denoising_strength requires a source image/ },
      { qs: `prompt=cat&scheduler=bogus`, pattern: /Unsupported scheduler/ },
      { qs: `prompt=cat&steps=999`, pattern: /Invalid steps/ },
      { qs: `prompt=cat&scale=99`, pattern: /Invalid scale/ },
    ];
    for (const { qs, pattern } of imageCases) {
      const res = await fetch(`${API_BASE}/api/generate/image?${qs}`, { method: 'POST' });
      expect(res.status, qs).toBe(400);
      expect((await res.json()).detail).toMatch(pattern);
    }

    const audioCases: Array<{ qs: string; pattern: RegExp }> = [
      { qs: `prompt=hi&type=bogus`, pattern: /Unsupported audio type/ },
      { qs: `prompt=hi&duration=99`, pattern: /Invalid duration/ },
      { qs: `prompt=hi&type=voice_clone`, pattern: /voice_clone requires a 'reference'/ },
    ];
    for (const { qs, pattern } of audioCases) {
      const res = await fetch(`${API_BASE}/api/generate/audio?${qs}`, { method: 'POST' });
      expect(res.status, qs).toBe(400);
      expect((await res.json()).detail).toMatch(pattern);
    }
  });
});

test.describe('Adversarial audit: storage edges', () => {
  test('storage upload accepts a traversal folder verbatim (characterized)', async () => {
    const folder = `../audit-trav-${RUN}`;
    const name = `audit-trav-${RUN}.png`;
    const uploaded = await apiUploadFile(name, TEST_FILES.image.buffer, TEST_FILES.image.mime, folder);
    try {
      expect(uploaded.path).toBe(`${folder}/${name}`);
    } finally {
      await apiDeleteFile(uploaded.path).catch(() => {});
    }
  });

  test('create-folder is idempotent for a duplicate path', async () => {
    const folder = `audit-dup-${RUN}`;
    const first = await fetch(`${API_BASE}/api/storage/create-folder?folder_path=${encodeURIComponent(folder)}`, { method: 'POST' });
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    const second = await fetch(`${API_BASE}/api/storage/create-folder?folder_path=${encodeURIComponent(folder)}`, { method: 'POST' });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);
    expect(firstBody.path).toBe(`${folder}/`);

    await apiDeleteFile(`${folder}/`).catch(() => {});
  });
});

test.describe('Adversarial audit: uninventoried UI states', () => {
  test('editor page for an unknown asset id shows the not-found error card', async ({ page }) => {
    await page.goto('/editor/999999999');
    await expect(page.getByTestId('editor-error')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('editor-error')).toContainText(/not found in the catalog/i);
  });

  test('editor adjust panel rotate steps clamp at 45 degrees and crop aspect selection updates the recipe', async ({ page }) => {
    test.setTimeout(120_000);
    const srcName = `e2e-audit-editor-${RUN}.png`;
    await apiUploadFile(srcName, TEST_FILES.image.buffer, TEST_FILES.image.mime);
    try {
      const catalog = await apiFetchMediaCatalog();
      const asset = catalog.find((a: any) => a.file_path === srcName);
      expect(asset, 'source asset should be catalogued').toBeTruthy();

      await page.goto(`/editor/${asset.id}`);
      await expect(page.getByTestId('adjust-panel')).toBeVisible({ timeout: 15000 });

      // Rotate +5 twice, then -5 once.
      await page.getByTestId('adjust-rotate-plus').click();
      await page.getByTestId('adjust-rotate-plus').click();
      await expect(page.getByTestId('adjust-rotate-value')).toHaveText('10°');
      await page.getByTestId('adjust-rotate-minus').click();
      await expect(page.getByTestId('adjust-rotate-value')).toHaveText('5°');
      await expect(page.getByTestId('editor-recipe-json')).toContainText('"rotate":5');

      // Clamp: repeated plus clicks stop at 45°.
      for (let i = 0; i < 10; i++) await page.getByTestId('adjust-rotate-plus').click();
      await expect(page.getByTestId('adjust-rotate-value')).toHaveText('45°');

      // Crop aspect select drives the recipe.
      await page.getByTestId('adjust-crop').selectOption('16:9');
      await expect(page.getByTestId('adjust-crop')).toHaveValue('16:9');
      await expect(page.getByTestId('editor-recipe-json')).toContainText('16:9');
    } finally {
      await apiDeleteFile(srcName).catch(() => {});
    }
  });

  test('catalog panel shows the query failure card when the media API fails and recovers via Retry Query', async ({ page }) => {
    await page.route('**/api/media*', (route) => route.abort('failed'));
    await page.goto('/');
    await navigateToTab(page, 'Catalog');
    await expect(page.getByText('Query Integration Failure')).toBeVisible({ timeout: 15000 });

    await page.unroute('**/api/media*');
    await page.getByRole('button', { name: /Retry Query/i }).click();
    await expect(page.getByText('Query Integration Failure')).toBeHidden({ timeout: 15000 });
  });

  test('generation panel video tab keeps Trigger Generation disabled until a source image is typed', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Generative AI');
    await page.getByRole('button', { name: /SVD Image-to-Video/i }).click();

    const source = page.getByPlaceholder('e.g. condition_frame.png');
    await expect(source).toBeVisible({ timeout: 10000 });
    const trigger = page.getByRole('button', { name: /Trigger Generation/i });
    await expect(trigger).toBeDisabled();

    await source.fill('audit-source.png');
    await expect(trigger).toBeEnabled();
  });
});
