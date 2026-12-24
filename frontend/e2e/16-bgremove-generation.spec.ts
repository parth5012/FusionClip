import { test, expect, API_BASE, TEST_FILES, apiResetSecrets, navigateToTab } from './fixtures';

/**
 * Suite 16 — Background Removal & Generation Contracts
 *
 * Covers the background-removal surface (presets/tiers, path validation,
 * missing storage source, unknown task status) and the generation endpoints
 * that no other spec touches (tts, voice-list, sound-effect, voice-clone,
 * music, video, gemini image/video).
 *
 * No real provider call is ever made: the secret store is reset before every
 * test and only validation / missing-key contracts are asserted. The two UI
 * tests never leave the browser: the text-generation call and the secrets
 * status are fulfilled by page.route, so a provider outage cannot flake them.
 */

async function postJson(url: string, payload: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

test.describe('Background Removal & Generation Contracts', () => {
  // The secret endpoints are unauthenticated shared server state; another
  // suite may have stored (fake) keys, which would turn "no key" requests
  // into real provider calls. Reset so every assertion is order-independent.
  test.beforeEach(async () => {
    await apiResetSecrets();
  });

  test.afterAll(async () => {
    await apiResetSecrets();
  });

  test('bgremove presets and tiers endpoints describe the same tier surface', async () => {
    const presetsRes = await fetch(`${API_BASE}/api/bgremove/presets`);
    expect(presetsRes.status).toBe(200);
    expect(presetsRes.headers.get('content-type')).toContain('application/json');

    const presets = await presetsRes.json();
    expect(presets.tiers).toEqual(['fast', 'quality']);
    expect(presets.default_tier).toBe('fast');
    expect(presets.models).toMatchObject({ fast: 'u2net', quality: 'birefnet-general' });
    expect(typeof presets.descriptions.fast).toBe('string');
    expect(presets.descriptions.fast.length).toBeGreaterThan(0);
    expect(typeof presets.descriptions.quality).toBe('string');
    expect(typeof presets.requirements.fast).toBe('string');
    expect(typeof presets.requirements.quality).toBe('string');

    // /tiers is documented as an alias of /presets.
    const tiersRes = await fetch(`${API_BASE}/api/bgremove/tiers`);
    expect(tiersRes.status).toBe(200);
    expect(await tiersRes.json()).toEqual(presets);
  });

  test('bgremove rejects a request without image_path with 422', async () => {
    const res = await postJson(`${API_BASE}/api/bgremove`, {});
    expect(res.status).toBe(422);

    const body = await res.json();
    expect(Array.isArray(body.detail)).toBeTruthy();
    expect(body.detail[0].loc).toContain('image_path');
    expect(body.detail[0].type).toBe('missing');
  });

  test('bgremove rejects unsafe and video image_path values with 400', async () => {
    const cases = [
      { path: '../secret.png', expected: /Invalid image_path/ },
      { path: '/etc/passwd.png', expected: /Invalid image_path/ },
      { path: 'evil\\name.png', expected: /Invalid image_path/ },
      { path: 'movie.mp4', expected: /video_input_not_supported/ },
    ];

    for (const { path, expected } of cases) {
      const res = await postJson(`${API_BASE}/api/bgremove`, { image_path: path });
      const body = await res.json();
      // Pack the case into the assertion so a failure names the offending path.
      expect({ path, status: res.status }).toEqual({ path, status: 400 });
      expect(body.detail).toMatch(expected);
    }
  });

  test('bgremove rejects an unsupported tier with 400', async () => {
    const res = await postJson(`${API_BASE}/api/bgremove`, {
      image_path: 'e2e-nonexistent-source.png',
      tier: 'ultra',
    });
    expect(res.status).toBe(400);

    const body = await res.json();
    expect(body.detail).toMatch(/Unsupported background removal tier/);
    expect(body.detail).toContain('ultra');
    expect(body.detail).toContain('fast');
    expect(body.detail).toContain('quality');
  });

  test('bgremove reports a missing storage object as 400 source_not_found', async () => {
    const missingPath = 'e2e/definitely-missing-bgremove-source.png';
    const res = await postJson(`${API_BASE}/api/bgremove`, { image_path: missingPath });
    expect(res.status).toBe(400);

    const body = await res.json();
    expect(body.detail).toMatch(/^source_not_found:/);
    expect(body.detail).toContain(missingPath);
  });

  test('bgremove status for an unknown task id returns 404', async () => {
    const taskId = `e2e-unknown-bgremove-${Date.now()}`;
    const res = await fetch(`${API_BASE}/api/bgremove/status/${encodeURIComponent(taskId)}`);
    expect(res.status).toBe(404);

    const body = await res.json();
    expect(body.detail).toBe(`Task '${taskId}' not found`);
  });

  test('tts endpoint requires text and returns documented 503 without an ElevenLabs key', async () => {
    // Missing required query param -> framework validation error.
    const noText = await fetch(`${API_BASE}/api/generate/tts`, { method: 'POST' });
    expect(noText.status).toBe(422);
    const noTextBody = await noText.json();
    expect(noTextBody.detail[0].loc).toContain('text');

    // Documented contract (route docstring): ElevenLabs-only route, so a
    // missing key is a configuration error (503), never invented audio.
    const res = await fetch(
      `${API_BASE}/api/generate/tts?text=${encodeURIComponent('e2e hello')}&stability=0.4&clarity=0.8`,
      { method: 'POST' },
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.detail).toMatch(/No ElevenLabs API key configured/);
  });

  test('voice-list without an ElevenLabs key returns documented 503', async () => {
    const res = await fetch(`${API_BASE}/api/generate/voice-list`);
    expect(res.status).toBe(503);

    const body = await res.json();
    expect(body.detail).toMatch(/No ElevenLabs API key configured/);
  });

  test('sound-effect validates prompt and reports a missing key as 503', async () => {
    const empty = new FormData();
    empty.append('duration_seconds', '2');
    const missing = await fetch(`${API_BASE}/api/generate/sound-effect`, {
      method: 'POST',
      body: empty,
    });
    expect(missing.status).toBe(422);
    const missingBody = await missing.json();
    expect(missingBody.detail[0].loc).toContain('prompt');

    const fd = new FormData();
    fd.append('prompt', 'wooden door slam');
    fd.append('duration_seconds', '2');
    const res = await fetch(`${API_BASE}/api/generate/sound-effect`, {
      method: 'POST',
      body: fd,
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.detail).toMatch(/No ElevenLabs API key configured/);
  });

  test('voice-clone validates the sample upload and reports a missing key as 503', async () => {
    const noFile = new FormData();
    noFile.append('voice_name', 'e2e-clone');
    const missing = await fetch(`${API_BASE}/api/generate/voice-clone`, {
      method: 'POST',
      body: noFile,
    });
    expect(missing.status).toBe(422);
    const missingBody = await missing.json();
    expect(missingBody.detail[0].loc).toContain('file');

    // The key check runs before the sample is parsed, so a real WAV fixture
    // with no key configured must stop at 503 without touching ElevenLabs.
    const fd = new FormData();
    fd.append(
      'file',
      new Blob([new Uint8Array(TEST_FILES.audio.buffer)], { type: TEST_FILES.audio.mime }),
      TEST_FILES.audio.name,
    );
    fd.append('voice_name', 'e2e-clone');
    const res = await fetch(`${API_BASE}/api/generate/voice-clone`, {
      method: 'POST',
      body: fd,
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.detail).toMatch(/No ElevenLabs API key configured/);
  });

  test('music and video endpoints validate parameters before running inference', async () => {
    // MusicGen: required prompt and typed int params are rejected up front.
    const musicMissing = await fetch(`${API_BASE}/api/generate/music`, { method: 'POST' });
    expect(musicMissing.status).toBe(422);
    expect((await musicMissing.json()).detail[0].loc).toContain('prompt');

    const musicBadDuration = await fetch(
      `${API_BASE}/api/generate/music?prompt=ambient&duration=not-a-number`,
      { method: 'POST' },
    );
    expect(musicBadDuration.status).toBe(422);

    // SVD: required source, frame/fps ranges, path safety, and storage lookup
    // all reject before any GPU work is dispatched.
    const videoMissing = await fetch(`${API_BASE}/api/generate/video`, { method: 'POST' });
    expect(videoMissing.status).toBe(422);

    const badFrames = await fetch(`${API_BASE}/api/generate/video?source=x.png&num_frames=1`, {
      method: 'POST',
    });
    expect(badFrames.status).toBe(400);
    expect((await badFrames.json()).detail).toMatch(/Invalid num_frames/);

    const badFps = await fetch(`${API_BASE}/api/generate/video?source=x.png&fps=0`, {
      method: 'POST',
    });
    expect(badFps.status).toBe(400);
    expect((await badFps.json()).detail).toMatch(/Invalid fps/);

    const traversal = await fetch(
      `${API_BASE}/api/generate/video?source=${encodeURIComponent('../evil.png')}`,
      { method: 'POST' },
    );
    expect(traversal.status).toBe(400);
    expect((await traversal.json()).detail).toMatch(/Invalid source/);

    const missingSource = await fetch(
      `${API_BASE}/api/generate/video?source=${encodeURIComponent('e2e-missing-video-source.png')}`,
      { method: 'POST' },
    );
    expect(missingSource.status).toBe(400);
    expect((await missingSource.json()).detail).toMatch(/not found or unreadable/);
  });

  test('gemini image and video endpoints validate prompt and missing key', async () => {
    const imageNoPrompt = await fetch(`${API_BASE}/api/generate/gemini/image`, { method: 'POST' });
    expect(imageNoPrompt.status).toBe(422);
    expect((await imageNoPrompt.json()).detail[0].loc).toContain('prompt');

    const videoNoPrompt = await fetch(`${API_BASE}/api/generate/gemini/video`, { method: 'POST' });
    expect(videoNoPrompt.status).toBe(422);

    const badTimeout = await fetch(`${API_BASE}/api/generate/gemini/video?prompt=x&timeout=0`, {
      method: 'POST',
    });
    expect(badTimeout.status).toBe(422);

    const image = await fetch(
      `${API_BASE}/api/generate/gemini/image?prompt=${encodeURIComponent('e2e sunset')}`,
      { method: 'POST' },
    );
    expect(image.status).toBe(503);
    expect((await image.json()).detail).toMatch(/No Gemini API key configured/);

    const video = await fetch(
      `${API_BASE}/api/generate/gemini/video?prompt=${encodeURIComponent('e2e sunset')}`,
      { method: 'POST' },
    );
    expect(video.status).toBe(503);
    expect((await video.json()).detail).toMatch(/No Gemini API key configured/);
  });

  test('generation panel renders modality tabs, capability cards, and key warnings', async ({
    page,
  }) => {
    // Pin the key status so the warning assertions do not depend on shared
    // server state or what another suite stored.
    await page.route('**/api/settings/secrets', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          gemini: { configured: false, last4: null },
          elevenlabs: { configured: false, last4: null },
        }),
      }),
    );

    await page.goto('/');
    await navigateToTab(page, 'Generative AI');

    await expect(page.getByText('Generative AI Intelligence Suite')).toBeVisible({
      timeout: 10000,
    });

    // One modality tab per generation surface.
    for (const label of [
      'Google Gemini Text',
      'Google Gemini Image',
      'ElevenLabs Speech (TTS)',
      'ElevenLabs Sound Effects',
      'ElevenLabs Voice Lab',
      'Flux / SDXL Sandbox',
      'SVD Image-to-Video',
    ]) {
      await expect(page.getByRole('button').filter({ hasText: label }).first()).toBeVisible();
    }

    // Capability cards.
    for (const card of ['Google Gemini', 'ElevenLabs', 'Flux / SDXL Sandbox']) {
      await expect(page.getByRole('heading', { name: card, exact: true })).toBeVisible();
    }

    // Missing-key warnings and the idle output stage.
    await expect(page.getByText('API Key Configuration Required')).toBeVisible();
    await expect(page.getByText('Google Gemini API Key Required')).toBeVisible();
    await expect(page.getByText('Status: IDLE')).toBeVisible();

    // The prompt form is ready to use.
    await expect(page.locator('textarea').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Trigger Generation/i })).toBeVisible();
  });

  test('generation panel surfaces a mocked provider failure as an error message', async ({
    page,
  }) => {
    let generateCalls = 0;
    await page.route('**/api/generate/text*', (route) => {
      generateCalls += 1;
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'E2E mocked provider failure: quota exceeded' }),
      });
    });

    await page.goto('/');
    await navigateToTab(page, 'Generative AI');

    const promptInput = page.locator('textarea').first();
    await expect(promptInput).toBeVisible({ timeout: 10000 });
    await promptInput.fill('A cyberpunk city in rainfall');

    await page.getByRole('button', { name: /Trigger Generation/i }).click();

    // Next.js mounts its own role=alert route announcer; scope to ours.
    const alert = page.getByRole('alert').filter({ hasText: 'Generation Failed' });
    await expect(alert).toBeVisible({ timeout: 15000 });
    await expect(alert).toContainText('Generation Failed');
    await expect(alert).toContainText('E2E mocked provider failure: quota exceeded');
    expect(generateCalls).toBe(1);
  });
});
