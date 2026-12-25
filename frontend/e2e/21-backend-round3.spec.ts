import { test, expect, APIRequestContext } from '@playwright/test';
import { API_BASE as API_URL, TEST_FILES } from './fixtures';

const makeTinyPngBuffer = () => TEST_FILES.image.buffer;
const uniqueName = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Round 3 backend adversarial audit — real bug fixes and uncovered router
 * contracts (tasks, media, tags, subtitles, storage, export, CORS, upscale,
 * editor, skin-enhance, generate, and settings/colab auth).
 */

async function uploadImage(
  request: APIRequestContext,
  filename: string,
  folder = '',
): Promise<{ path: string; id: number }> {
  const res = await request.post(`${API_URL}/api/storage/upload`, {
    timeout: 45000,
    multipart: {
      file: {
        name: filename,
        mimeType: 'image/png',
        buffer: makeTinyPngBuffer(),
      },
      folder,
    },
  });
  expect(res.ok(), `upload failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const body = await res.json();
  const path: string = body.path || body.key || (folder ? `${folder.replace(/\/$/, '')}/${filename}` : filename);

  // Resolve asset id via catalog listing
  const listRes = await request.get(`${API_URL}/api/media?limit=200`);
  expect(listRes.ok()).toBeTruthy();
  const items = await listRes.json();
  const match = items.find((a: any) => a.file_path === path || (a.title && a.title.includes(filename)));
  expect(match, `uploaded asset ${filename} not found in /api/media`).toBeTruthy();
  return { path, id: match.id };
}

async function cleanupAsset(request: APIRequestContext, path: string) {
  await request.delete(`${API_URL}/api/storage/delete`, { params: { path } }).catch(() => {});
}

test.describe('Round 3 backend: tasks validation and list filters', () => {
  test('POST /api/tasks/process rejects upscale migration and unknown task_type with 400', async ({ request }) => {
    const upscaleRes = await request.post(`${API_URL}/api/tasks/process`, {
      params: { path: 'a.png', task_type: 'upscale' },
    });
    expect(upscaleRes.status()).toBe(400);
    const upscaleBody = await upscaleRes.json();
    expect(String(upscaleBody.detail)).toContain('POST /api/upscale');

    const bogusRes = await request.post(`${API_URL}/api/tasks/process`, {
      params: { path: 'a.png', task_type: 'bogus_type' },
    });
    expect(bogusRes.status()).toBe(400);
    const bogusBody = await bogusRes.json();
    expect(String(bogusBody.detail)).toContain("Invalid task_type 'bogus_type'");
  });

  test('GET /api/tasks/list enforces pagination bounds and supports lowercase status + task_type alias', async ({ request }) => {
    const pageZero = await request.get(`${API_URL}/api/tasks/list`, { params: { page: 0 } });
    expect(pageZero.status()).toBe(422);

    const tooLarge = await request.get(`${API_URL}/api/tasks/list`, { params: { page_size: 201 } });
    expect(tooLarge.status()).toBe(422);

    const filtered = await request.get(`${API_URL}/api/tasks/list`, {
      params: { status: 'completed', task_type: 'thumbnail', page: 1, page_size: 10 },
    });
    expect(filtered.status()).toBe(200);
    const body = await filtered.json();
    expect(Array.isArray(body.tasks)).toBe(true);
    for (const t of body.tasks) {
      expect(t.status).toBe('COMPLETED');
      expect(t.name).toBe('thumbnail');
    }
  });
});

test.describe('Round 3 backend: media search, multi-tag AND, tag validation, subtitle isolation', () => {
  test('GET /api/media/search validates limit>=0, requires query, handles threshold>1 and % wildcard', async ({ request }) => {
    // Regression test for Round 3 bug fix: negative limit used to trigger unhandled 500
    const negLimit = await request.get(`${API_URL}/api/media/search`, {
      params: { query: 'test', limit: -1 },
    });
    expect(negLimit.status()).toBe(422);

    const missingQuery = await request.get(`${API_URL}/api/media/search`);
    expect(missingQuery.status()).toBe(422);

    const zeroLimit = await request.get(`${API_URL}/api/media/search`, {
      params: { query: 'probe', limit: 0 },
    });
    expect(zeroLimit.status()).toBe(200);
    expect(await zeroLimit.json()).toEqual([]);

    const highThreshold = await request.get(`${API_URL}/api/media/search`, {
      params: { query: 'probe', threshold: 1.1 },
    });
    expect(highThreshold.status()).toBe(200);
    expect(await highThreshold.json()).toEqual([]);

    // Characterize unescaped SQL LIKE wildcard matching
    const name = uniqueName('r3-wildcard');
    const uploaded = await uploadImage(request, `${name}.png`);
    try {
      const pct = await request.get(`${API_URL}/api/media/search`, {
        params: { query: '%', limit: 50 },
      });
      expect(pct.status()).toBe(200);
      const rows = await pct.json();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r: any) => typeof r.score === 'number')).toBe(true);
    } finally {
      await cleanupAsset(request, uploaded.path);
    }
  });

  test('multi-tag AND filtering works case-insensitively across tag + tags params', async ({ request }) => {
    const tagA = uniqueName('r3alpha').replace(/_/g, '-');
    const tagB = uniqueName('r3beta').replace(/_/g, '-');
    const assetA = await uploadImage(request, `${uniqueName('r3-mtag-a')}.png`);
    const assetB = await uploadImage(request, `${uniqueName('r3-mtag-b')}.png`);
    try {
      const putA = await request.put(`${API_URL}/api/media/${assetA.id}/tags`, {
        data: { tags: [tagA, tagB] },
      });
      expect(putA.status()).toBe(200);
      const putB = await request.put(`${API_URL}/api/media/${assetB.id}/tags`, {
        data: { tags: [tagA] },
      });
      expect(putB.status()).toBe(200);

      const url = `${API_URL}/api/media?tag=${encodeURIComponent(tagA.toUpperCase())}&tags=${encodeURIComponent(`${tagB},${tagA}`)}`;
      const res = await request.get(url);
      expect(res.status()).toBe(200);
      const items = await res.json();
      const ids = items.map((x: any) => x.id);
      expect(ids).toContain(assetA.id);
      expect(ids).not.toContain(assetB.id);

      const searchUrl = `${API_URL}/api/media/search?query=r3-mtag&tag=${encodeURIComponent(tagA)}&tag=${encodeURIComponent(tagB.toUpperCase())}`;
      const searchRes = await request.get(searchUrl);
      expect(searchRes.status()).toBe(200);
      const searchIds = (await searchRes.json()).map((x: any) => x.id);
      expect(searchIds).toContain(assetA.id);
      expect(searchIds).not.toContain(assetB.id);
    } finally {
      await cleanupAsset(request, assetA.path);
      await cleanupAsset(request, assetB.path);
    }
  });

  test('PUT /api/media/{id}/tags deduplicates, skips blanks, clears with [], and enforces length caps', async ({ request }) => {
    const asset = await uploadImage(request, `${uniqueName('r3-tags')}.png`);
    const baseTag = uniqueName('r3dup').replace(/_/g, '-');
    try {
      const dedup = await request.put(`${API_URL}/api/media/${asset.id}/tags`, {
        data: { tags: [baseTag, ` ${baseTag.toUpperCase()} `, '   '] },
      });
      expect(dedup.status()).toBe(200);
      const dedupBody = await dedup.json();
      expect(dedupBody.tags).toHaveLength(1);

      const cleared = await request.put(`${API_URL}/api/media/${asset.id}/tags`, {
        data: { tags: [] },
      });
      expect(cleared.status()).toBe(200);
      expect((await cleared.json()).tags).toEqual([]);

      // Unassigned/nonexistent tag delete currently returns 200 idempotently
      const missDel = await request.delete(`${API_URL}/api/media/${asset.id}/tags/999999`);
      expect(missDel.status()).toBe(200);

      const tooMany = await request.put(`${API_URL}/api/media/${asset.id}/tags`, {
        data: { tags: Array.from({ length: 51 }, (_, i) => `t${i}`) },
      });
      expect(tooMany.status()).toBe(422);

      const tooLong = await request.post(`${API_URL}/api/tags`, {
        data: { name: 'a'.repeat(65) },
      });
      expect(tooLong.status()).toBe(422);
    } finally {
      await cleanupAsset(request, asset.path);
    }
  });

  test('subtitles enforce cross-asset isolation and 2MB max upload size', async ({ request }) => {
    const assetA = await uploadImage(request, `${uniqueName('r3-sub-a')}.png`);
    const assetB = await uploadImage(request, `${uniqueName('r3-sub-b')}.png`);
    try {
      const uploadSub = await request.post(`${API_URL}/api/media/${assetA.id}/subtitles`, {
        multipart: {
          file: {
            name: 'track.vtt',
            mimeType: 'text/vtt',
            buffer: Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n'),
          },
          label: 'English',
          language: 'en',
        },
      });
      expect(uploadSub.status()).toBe(200);
      const track = await uploadSub.json();

      // Asset B must not access or delete Asset A's subtitle track
      const crossGet = await request.get(`${API_URL}/api/media/${assetB.id}/subtitles/${track.id}/content`);
      expect(crossGet.status()).toBe(404);
      const crossDel = await request.delete(`${API_URL}/api/media/${assetB.id}/subtitles/${track.id}`);
      expect(crossDel.status()).toBe(404);

      // >2MB subtitle upload is rejected with 400
      const oversized = Buffer.alloc(2 * 1024 * 1024 + 16, 'a');
      const header = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n');
      header.copy(oversized);
      const bigRes = await request.post(`${API_URL}/api/media/${assetA.id}/subtitles`, {
        multipart: {
          file: { name: 'big.vtt', mimeType: 'text/vtt', buffer: oversized },
          label: 'Big',
          language: 'en',
        },
      });
      expect(bigRes.status()).toBe(400);
      expect(await bigRes.text()).toContain('exceeds maximum allowed size');

      await request.delete(`${API_URL}/api/media/${assetA.id}/subtitles/${track.id}`);
    } finally {
      await cleanupAsset(request, assetA.path);
      await cleanupAsset(request, assetB.path);
    }
  });
});

test.describe('Round 3 backend: storage, export, and CORS', () => {
  test('storage create-folder rejects slashes-only path and upload rejects missing file', async ({ request }) => {
    const slashRes = await request.post(`${API_URL}/api/storage/create-folder`, {
      params: { folder_path: '///' },
    });
    expect(slashRes.status()).toBe(400);
    expect((await slashRes.json()).detail).toBe('Invalid folder path');

    const emptyUpload = await request.post(`${API_URL}/api/storage/upload`, {
      multipart: {},
    });
    expect(emptyUpload.status()).toBe(422);
  });

  test('storage delete removes S3 object (characterizes orphan DB row)', async ({ request }) => {
    const name = uniqueName('r3-del-sync');
    const uploaded = await uploadImage(request, `${name}.png`);
    const delRes = await request.delete(`${API_URL}/api/storage/delete`, {
      params: { path: uploaded.path },
    });
    expect(delRes.status()).toBe(200);

    const listRes = await request.get(`${API_URL}/api/storage/list`);
    const listBody = await listRes.json();
    const s3Keys = (listBody.files || listBody || []).map((f: any) => f.path || f.key || f.name);
    expect(s3Keys.some((k: string) => k && k.includes(name))).toBe(false);

    // Characterize: storage/delete currently only deletes from S3, leaving MediaAsset row in Postgres
    const mediaRes = await request.get(`${API_URL}/api/media?limit=200`);
    const mediaItems = await mediaRes.json();
    expect(mediaItems.some((a: any) => a.id === uploaded.id)).toBe(true);
  });

  test('export status/download return 404 for non-export task ids and batch remaps validation errors to 400', async ({ request }) => {
    // Regression test for Round 3 bug fix: non-export task ids must NOT fabricate export ZIP URLs
    const tasksRes = await request.get(`${API_URL}/api/tasks/list`, {
      params: { task_type: 'thumbnail', page_size: 1 },
    });
    expect(tasksRes.status()).toBe(200);
    const thumbTasks = (await tasksRes.json()).tasks;
    if (thumbTasks.length > 0) {
      const tid = thumbTasks[0].task_id;
      const statusRes = await request.get(`${API_URL}/api/export/${tid}`);
      expect(statusRes.status()).toBe(404);
      const dlRes = await request.get(`${API_URL}/api/export/download/${tid}`);
      expect(dlRes.status()).toBe(404);
    }

    // main.py remaps RequestValidationError to 400 under /api/export*
    const badType = await request.post(`${API_URL}/api/export/batch`, {
      data: { asset_ids: ['not-an-int'] },
    });
    expect(badType.status()).toBe(400);

    // Duplicate asset_ids are accepted
    const asset = await uploadImage(request, `${uniqueName('r3-exp-dup')}.png`);
    try {
      const dupRes = await request.post(`${API_URL}/api/export/batch`, {
        data: { asset_ids: [asset.id, asset.id] },
      });
      expect(dupRes.status()).toBe(200);
      expect((await dupRes.json()).task_id).toBeTruthy();
    } finally {
      await cleanupAsset(request, asset.path);
    }
  });

  test('CORS rejects disallowed origin, omits credentials, and POST / returns 405', async ({ request }) => {
    const evil = await request.fetch(`${API_URL}/api/settings`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(evil.headers()['access-control-allow-origin']).not.toBe('https://evil.example');
    expect(evil.headers()['access-control-allow-credentials']).not.toBe('true');

    const ok = await request.fetch(`${API_URL}/api/settings`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(ok.headers()['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers()['access-control-allow-credentials']).not.toBe('true');

    const postRoot = await request.post(`${API_URL}/`);
    expect(postRoot.status()).toBe(405);
  });
});

test.describe('Round 3 backend: upscale, editor, skin-enhance, generate, and settings edge cases', () => {
  test('upscale rejects malformed JSON (400), invalid legacy body (422), NaN, and cross-mode controls', async ({ request }) => {
    // Regression tests for Round 3 bug fixes
    const badJson = await request.fetch(`${API_URL}/api/upscale?path=dummy.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: '{bad',
    });
    expect(badJson.status()).toBe(400);

    const badLegacy = await request.post(`${API_URL}/api/upscale?path=dummy.png`, {
      data: { denoising_strength: 'not-a-float' },
    });
    expect(badLegacy.status()).toBe(422);

    const nanCreativity = await request.fetch(`${API_URL}/api/upscale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: '{"image_path":"a.png","creativity":NaN}',
    });
    expect(nanCreativity.status()).toBe(400);

    const precWithCreative = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', mode: 'precision', creativity: 5 },
    });
    expect(precWithCreative.status()).toBe(422);

    const creativeWithPrec = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', mode: 'creative', engine: 'hat' },
    });
    expect(creativeWithPrec.status()).toBe(422);

    const badPreset = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', preset: 'ultra_invalid' },
    });
    expect(badPreset.status()).toBe(400);

    const badCat = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', category: 'mars_landscape' },
    });
    expect(badCat.status()).toBe(400);

    const outOfRange = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', creativity: 11 },
    });
    expect(outOfRange.status()).toBe(400);

    const badSharp = await request.post(`${API_URL}/api/upscale`, {
      data: { image_path: 'a.png', mode: 'precision', sharpness: 101 },
    });
    expect(badSharp.status()).toBe(422);
  });

  test('editor validates slider types/bounds, cropAspect alias, corrupt image, and missing GET /recipes', async ({ request }) => {
    const asset = await uploadImage(request, `${uniqueName('r3-edit')}.png`);
    const badPngName = `${uniqueName('r3-corrupt')}.png`;
    const badUpload = await request.post(`${API_URL}/api/storage/upload`, {
      multipart: {
        file: { name: badPngName, mimeType: 'image/png', buffer: Buffer.from('not really a png') },
        folder: '',
      },
    });
    expect(badUpload.ok()).toBeTruthy();

    try {
      const badPayloads = [
        { source_path: asset.path, recipe: { exposure: true } },
        { source_path: asset.path, recipe: { exposure: 12.5 } },
        { source_path: asset.path, recipe: { grain: -1 } },
        { source_path: asset.path, recipe: { rotate: 46 } },
        { source_path: asset.path, recipe: { crop_aspect: '9:16' } },
      ];
      for (const data of badPayloads) {
        const res = await request.post(`${API_URL}/api/editor/recipe`, { data });
        expect(res.status(), JSON.stringify(data)).toBe(400);
      }

      const nonFinite = await request.fetch(`${API_URL}/api/editor/recipe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: `{"source_path":${JSON.stringify(asset.path)},"recipe":{"exposure":NaN}}`,
      });
      expect([400, 422]).toContain(nonFinite.status());

      const camelAlias = await request.post(`${API_URL}/api/editor/recipe`, {
        data: { source_path: asset.path, recipe: { cropAspect: '16:9' } },
      });
      expect(camelAlias.status()).toBe(200);
      const saved = await camelAlias.json();
      expect(saved.recipe?.crop_aspect || saved.crop_aspect).toBe('16:9');

      const corruptRes = await request.post(`${API_URL}/api/editor/render`, {
        timeout: 45000,
        data: { source_path: badPngName },
      });
      expect(corruptRes.status()).toBe(400);
      expect(await corruptRes.text()).toContain('source_unreadable');

      const missingList = await request.get(`${API_URL}/api/editor/recipes`, {
        params: { source_path: 'nonexistent-r3-xyz.png' },
      });
      expect(missingList.status()).toBe(200);
      expect((await missingList.json()).versions).toEqual([]);
    } finally {
      await cleanupAsset(request, asset.path);
      await cleanupAsset(request, badPngName);
    }
  });

  test('skin-enhance rejects non-finite NaN and unknown preset in flexible mode', async ({ request }) => {
    const nanRes = await request.fetch(`${API_URL}/api/skin-enhance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      data: '{"image_path":"a.png","sharpen":NaN}',
    });
    expect([400, 422]).toContain(nanRes.status());

    const badFlexPreset = await request.post(`${API_URL}/api/skin-enhance`, {
      data: { image_path: 'a.png', mode: 'flexible', preset: 'nonexistent_preset' },
    });
    expect(badFlexPreset.status()).toBe(400);
  });

  test('generate image/tts/gemini-video enforce parameter bounds and settings double-delete/token checks', async ({ request }) => {
    const badAspect = await request.post(`${API_URL}/api/generate/image`, {
      params: { prompt: 'cat', aspect_ratio: '16/9' },
    });
    expect(badAspect.status()).toBe(400);

    const badScale = await request.post(`${API_URL}/api/generate/image`, {
      params: { prompt: 'cat', scale: 30.1 },
    });
    expect(badScale.status()).toBe(400);

    const badProvider = await request.post(`${API_URL}/api/generate/image`, {
      params: { prompt: 'cat', provider: 'bad!' },
    });
    expect(badProvider.status()).toBe(400);

    const badTts = await request.post(`${API_URL}/api/generate/tts`, {
      data: { text: 'hello', voice_id: 'v1', stability: 1.5, clarity: -0.1 },
    });
    expect(badTts.status()).toBe(422);

    const badVideoTimeout = await request.post(`${API_URL}/api/generate/gemini/video`, {
      data: { prompt: 'wave', timeout: 0 },
    });
    expect(badVideoTimeout.status()).toBe(422);

    // Wrong (non-empty invalid) bridge token returns 401 on Colab HTTP endpoints
    const badToken = await request.get(`${API_URL}/api/colab/tasks/pending`, {
      headers: { Authorization: 'Bearer definitely-wrong-token' },
    });
    expect(badToken.status()).toBe(401);

    // Double delete returns 200 deleted=false when key absent
    const del1 = await request.delete(`${API_URL}/api/settings/secrets/gemini`);
    expect(del1.status()).toBe(200);
    const del2 = await request.delete(`${API_URL}/api/settings/secrets/gemini`);
    expect(del2.status()).toBe(200);
    expect((await del2.json()).deleted).toBe(false);
  });
});
