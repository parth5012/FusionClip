import { test, expect, APIRequestContext } from '@playwright/test';
import { API_BASE as API_URL, TEST_FILES } from './fixtures';

const uniqueName = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function uploadPng(request: APIRequestContext, filename: string, folder = '') {
  const res = await request.post(`${API_URL}/api/storage/upload`, {
    timeout: 45000,
    multipart: {
      file: { name: filename, mimeType: 'image/png', buffer: TEST_FILES.image.buffer },
      folder,
    },
  });
  expect(res.ok(), `upload failed: ${res.status()}`).toBeTruthy();
  const body = await res.json();
  const path = body.path || (folder ? `${folder}/${filename}` : filename);
  const items = await (await request.get(`${API_URL}/api/media`)).json();
  const match = items.find((a: any) => a.file_path === path);
  expect(match, `asset ${path} missing in /api/media`).toBeTruthy();
  return { path, id: match.id as number };
}

test.describe('Round 4 backend: storage DB/subtitle sync, FFmpeg exit code, and batch export ZIP', () => {
  test('DELETE /api/storage/delete removes MediaAsset DB row, subtitle S3 object, and blocks batch export', async ({ request }) => {
    const filename = `${uniqueName('r4-delsync')}.png`;
    const uploaded = await uploadPng(request, filename);

    // Attach a real subtitle track so subtitle cleanup on DELETE is exercised
    const subRes = await request.post(`${API_URL}/api/media/${uploaded.id}/subtitles`, {
      multipart: {
        file: {
          name: 'en.vtt',
          mimeType: 'text/vtt',
          buffer: Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n'),
        },
        label: 'English',
        language: 'en',
      },
    });
    expect(subRes.status()).toBe(200);
    const track = await subRes.json();
    expect(track.file_path).toBeTruthy();

    const delRes = await request.delete(`${API_URL}/api/storage/delete`, {
      params: { path: uploaded.path },
    });
    expect(delRes.status()).toBe(200);

    const itemsAfter = await (await request.get(`${API_URL}/api/media`)).json();
    expect(itemsAfter.some((a: any) => a.id === uploaded.id)).toBe(false);

    // Verify subtitle object is also gone from S3 listing
    const subPrefix = track.file_path.split('/').slice(0, -1).join('/') + '/';
    const s3SubList = await (await request.get(`${API_URL}/api/storage/list`, { params: { prefix: subPrefix } })).json();
    const s3SubKeys = (s3SubList.files || []).map((f: any) => f.path);
    expect(s3SubKeys).not.toContain(track.file_path);

    const exportRes = await request.post(`${API_URL}/api/export/batch`, {
      data: { asset_ids: [uploaded.id] },
    });
    expect(exportRes.status()).toBe(400);
  });

  test('POST /api/storage/create-folder rejects whitespace-only folder name with 400', async ({ request }) => {
    const res = await request.post(`${API_URL}/api/storage/create-folder`, {
      params: { folder_path: '   ' },
    });
    expect(res.status()).toBe(400);
  });

  test('POST /api/tasks/process transcode on corrupt mp4 fails instead of silently succeeding', async ({ request }) => {
    const badMp4 = `${uniqueName('r4-corrupt')}.mp4`;
    const up = await request.post(`${API_URL}/api/storage/upload`, {
      timeout: 45000,
      multipart: {
        file: { name: badMp4, mimeType: 'video/mp4', buffer: Buffer.from('NOT_A_VALID_MP4_STREAM') },
        folder: '',
      },
    });
    expect(up.ok()).toBeTruthy();

    try {
      const start = await request.post(`${API_URL}/api/tasks/process`, {
        params: { path: badMp4, task_type: 'transcode' },
      });
      expect(start.ok()).toBeTruthy();
      const { task_id } = await start.json();
      expect(task_id).toBeTruthy();

      await expect
        .poll(
          async () => {
            const st = await request.get(`${API_URL}/api/tasks/status/${task_id}`);
            if (!st.ok()) return 'PENDING';
            const body = await st.json();
            return String(body.state || body.status || '').toUpperCase();
          },
          { timeout: 30000, intervals: [500, 1000] },
        )
        .toMatch(/FAIL/);

      // Non-vacuous search check by BOTH task_id and task name
      const byId = await (await request.get(`${API_URL}/api/tasks/list`, {
        params: { search: task_id, page: 1, page_size: 10 },
      })).json();
      expect(byId.tasks.length).toBeGreaterThan(0);
      expect(byId.tasks.some((t: any) => t.task_id === task_id)).toBe(true);

      const byName = await (await request.get(`${API_URL}/api/tasks/list`, {
        params: { search: 'transcode', page: 1, page_size: 10 },
      })).json();
      expect(byName.tasks.length).toBeGreaterThan(0);
      expect(byName.tasks.every((t: any) => `${t.name} ${t.task_id} ${t.error || ''} ${t.traceback || ''}`.toLowerCase().includes('transcode'))).toBe(true);
    } finally {
      await request.delete(`${API_URL}/api/storage/delete`, { params: { path: badMp4 } }).catch(() => {});
    }
  });

  test('POST /api/storage/download-batch fails on missing object instead of producing empty SUCCESS ZIP', async ({ request }) => {
    const start = await request.post(`${API_URL}/api/storage/download-batch`, {
      data: { paths: [`missing-${Date.now()}.bin`], format: 'original' },
    });
    expect(start.ok()).toBeTruthy();
    const { task_id } = await start.json();
    expect(task_id).toBeTruthy();

    await expect
      .poll(
        async () => {
          const st = await request.get(`${API_URL}/api/tasks/status/${task_id}`);
          if (!st.ok()) return 'PENDING';
          const body = await st.json();
          return String(body.state || body.status || '').toUpperCase();
        },
        { timeout: 25000, intervals: [500, 1000] },
      )
      .toMatch(/FAIL/);
  });
});

test.describe('Round 4 backend: Colab disconnect split-brain and generation NaN/empty/music guards', () => {
  test('POST /api/colab/tunnel status=disconnected clears live connected flag immediately', async ({ request }) => {
    // First establish connected state via HTTP metrics (matches backend config default)
    const secret = process.env.FUSIONCLIP_SECRET_KEY || 'fusionclip-dev-insecure-key-change-me';
    const metricsRes = await request.post(`${API_URL}/api/colab/metrics`, {
      headers: { Authorization: `Bearer ${secret}` },
      data: { vram_used: 1, vram_total: 16, ram_used: 2, ram_total: 32, cpu_load: 10 },
    });
    expect(metricsRes.status()).toBe(200);

    // Confirm empty prompt STILL fails fast with 400 even while Colab is connected
    const emptyWhileConnected = await request.post(`${API_URL}/api/generate/text`, {
      timeout: 10000,
      params: { prompt: '   ' },
    });
    expect(emptyWhileConnected.status()).toBe(400);

    const disc = await request.post(`${API_URL}/api/colab/tunnel`, {
      params: { url: 'https://disc.trycloudflare.com', status: 'disconnected' },
    });
    expect(disc.status()).toBe(200);

    // Non-empty prompt with no Gemini key still returns mock quickly (no 60s Colab hang)
    const gen = await request.post(`${API_URL}/api/generate/text`, {
      timeout: 10000,
      params: { prompt: 'quick storyboard check' },
    });
    expect(gen.status()).toBe(200);
    const body = await gen.json();
    expect(body.status).toBe('COMPLETED');
    expect(String(body.output)).toContain('mock');
  });

  test('generate/text rejects empty prompt, audio/image reject NaN, and music validates duration', async ({ request }) => {
    const emptyText = await request.post(`${API_URL}/api/generate/text`, {
      params: { prompt: '' },
    });
    expect(emptyText.status()).toBe(400);

    const blankText = await request.post(`${API_URL}/api/generate/text`, {
      params: { prompt: '   ' },
    });
    expect(blankText.status()).toBe(400);

    const nanAudio = await request.post(`${API_URL}/api/generate/audio`, {
      params: { prompt: 'hi', duration: 'NaN' },
    });
    expect([400, 422]).toContain(nanAudio.status());

    const nanImage = await request.post(`${API_URL}/api/generate/image`, {
      params: { prompt: 'cat', scale: 'NaN' },
    });
    expect([400, 422]).toContain(nanImage.status());

    const badMusicDur = await request.post(`${API_URL}/api/generate/music`, {
      params: { prompt: 'ambient', duration: 0 },
    });
    expect(badMusicDur.status()).toBe(422);

    const emptyMusicPrompt = await request.post(`${API_URL}/api/generate/music`, {
      params: { prompt: '   ', duration: 15 },
    });
    expect(emptyMusicPrompt.status()).toBe(400);
  });
});
