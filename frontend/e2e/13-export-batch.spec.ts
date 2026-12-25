import {
  test,
  expect,
  API_BASE,
  TEST_FILES,
  apiUploadFile,
  apiDeleteFile,
  apiFetchMediaCatalog,
  navigateToTab,
} from './fixtures';

/**
 * Suite 13 — Export Pipeline & Batch Download
 *
 * Covers the asset export API (/api/export/*), the storage batch-zip endpoint
 * (/api/storage/download-batch) and the FileManager bulk-export UI.
 *
 * Environment note: export tasks are dispatched to Celery's default queue.
 * The e2e worker consumes that queue too, so tasks move PENDING -> PROCESSING
 * -> COMPLETED quickly. Assertions therefore accept any in-flight state and
 * poll for completion where the outcome matters.
 */
test.describe('Export & Batch Download', () => {
  const createdPaths: string[] = [];
  const exportTaskIds: string[] = [];
  const batchTaskIds: string[] = [];

  const uniqueName = (label: string) =>
    `e2e-export-${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}.png`;

  async function postJson(path: string, body: unknown): Promise<Response> {
    return fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /** Poll the media catalog until the uploaded object is indexed, then return its asset id. */
  async function findAssetId(filePath: string, timeoutMs = 15_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const catalog = await apiFetchMediaCatalog();
      const match = catalog.find((asset: any) => asset.file_path === filePath);
      if (match) return match.id as number;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Asset ${filePath} did not appear in the media catalog`);
  }

  /** Upload a uniquely named image and resolve its MediaAsset database id. */
  async function seedAsset(label: string): Promise<{ id: number; path: string }> {
    const name = uniqueName(label);
    const uploaded = await apiUploadFile(name, TEST_FILES.image.buffer, TEST_FILES.image.mime);
    createdPaths.push(uploaded.path);
    const id = await findAssetId(uploaded.path);
    return { id, path: uploaded.path };
  }

  async function createExportBatch(
    assetIds: number[],
  ): Promise<{ task_id: string; status: string; message: string }> {
    const res = await postJson('/api/export/batch', { asset_ids: assetIds });
    expect(res.ok).toBeTruthy();
    const body = await res.json();
    expect(body.task_id).toBeTruthy();
    exportTaskIds.push(body.task_id);
    return body;
  }

  test.afterAll(async () => {
    // Best-effort cleanup of everything this suite created.
    for (const path of createdPaths) {
      await apiDeleteFile(path).catch(() => {});
    }
    for (const id of exportTaskIds) {
      await apiDeleteFile(`exports/export_${id}.zip`).catch(() => {});
    }
    for (const id of batchTaskIds) {
      await apiDeleteFile(`exports/batch_${id}.zip`).catch(() => {});
    }
  });

  /* ────────────────────────── POST /api/export/batch ───────────────────── */

  test('POST /api/export/batch rejects an empty asset list with 400', async () => {
    // Explicit empty list and omitted field (schema default) both mean "nothing selected".
    for (const payload of [{ asset_ids: [] }, {}]) {
      const res = await postJson('/api/export/batch', payload);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(String(body.detail)).toContain('No assets selected');
    }
  });

  test('POST /api/export/batch rejects unknown asset ids with 400', async () => {
    const res = await postJson('/api/export/batch', { asset_ids: [987654321] });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.detail)).toContain('not found');
  });

  test('POST /api/export/batch rejects more than 100 asset ids', async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => 900000 + i);
    const res = await postJson('/api/export/batch', { asset_ids: tooMany });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('100');
  });

  test('POST /api/export/batch enqueues a task that GET /api/export/{task_id} reports', async () => {
    const asset = await seedAsset('enqueue');
    const created = await createExportBatch([asset.id]);

    expect(created.message).toContain('Batch export initiated');
    expect(created.status).toBe('PENDING');

    const res = await fetch(`${API_BASE}/api/export/${created.task_id}`);
    expect(res.ok).toBeTruthy();
    const status = await res.json();
    expect(status.task_id).toBe(created.task_id);
    // The worker consumes the default queue, so the task may already be
    // in flight (or even done) by the time we read it back.
    expect(['PENDING', 'PROCESSING', 'COMPLETED']).toContain(status.status);
    expect(typeof status.progress).toBe('number');
    expect(status.progress).toBeGreaterThanOrEqual(0);
    if (status.status !== 'COMPLETED') {
      expect(status.download_url).toBeNull();
      expect(status.filename).toBeNull();
    }
  });

  /* ─────────────────────── GET /api/export/{task_id} ──────────────────── */

  test('GET /api/export/status/{task_id} returns the same record as GET /api/export/{task_id}', async () => {
    const asset = await seedAsset('alias');
    const created = await createExportBatch([asset.id]);

    const viaId = await (await fetch(`${API_BASE}/api/export/${created.task_id}`)).json();
    const viaStatus = await (
      await fetch(`${API_BASE}/api/export/status/${created.task_id}`)
    ).json();

    // The worker may advance status/progress between the two reads; identity
    // and lifecycle fields must agree, and both statuses must be plausible
    // points on the same lifecycle.
    const { progress: _p1, status: _s1, ...idRest } = viaId;
    const { progress: _p2, status: _s2, ...statusRest } = viaStatus;
    expect(statusRest).toEqual(idRest);
    expect(['PENDING', 'PROCESSING', 'COMPLETED']).toContain(viaId.status);
    expect(['PENDING', 'PROCESSING', 'COMPLETED']).toContain(viaStatus.status);
    expect(typeof viaId.progress).toBe('number');
    expect(typeof viaStatus.progress).toBe('number');
  });

  test('export status endpoints return 404 for an unknown task id', async () => {
    const unknownId = `e2e-unknown-${Date.now()}`;
    for (const path of [`/api/export/${unknownId}`, `/api/export/status/${unknownId}`]) {
      const res = await fetch(`${API_BASE}${path}`);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(String(body.detail)).toContain('Export task not found');
    }
  });

  /* ──────────────────── GET /api/export/download/{task_id} ───────────── */

  test('GET /api/export/download/{task_id} returns 404 for an unknown task id', async () => {
    const res = await fetch(`${API_BASE}/api/export/download/e2e-unknown-${Date.now()}`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(String(body.detail)).toContain('Export task not found');
  });

  test('GET /api/export/download/{task_id} rejects an export that has not completed', async () => {
    const asset = await seedAsset('pending-download');
    const created = await createExportBatch([asset.id]);

    const res = await fetch(`${API_BASE}/api/export/download/${created.task_id}`);
    if (res.status === 400) {
      // Still in flight: the guard refuses with the current status.
      const body = await res.json();
      expect(String(body.detail)).toContain('not completed');
    } else {
      // The worker finished first (tiny zip): the completed-download
      // contract must hold instead. Completion is covered deterministically
      // by the poll-to-completed test below.
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.task_id).toBe(created.task_id);
      expect(body.download_url).toContain(`exports/export_${created.task_id}.zip`);
    }
  });

  test('export completes and the download endpoint returns its presigned URL', async () => {
    test.setTimeout(90_000);
    const asset = await seedAsset('complete-download');
    const created = await createExportBatch([asset.id]);

    // Poll the status record until the worker finishes the zip.
    let status: any = null;
    await expect
      .poll(
        async () => {
          const res = await fetch(`${API_BASE}/api/export/${created.task_id}`);
          status = await res.json();
          return status.status;
        },
        { timeout: 60_000 },
      )
      .toBe('COMPLETED');
    expect(status.filename).toBeTruthy();

    const res = await fetch(`${API_BASE}/api/export/download/${created.task_id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.task_id).toBe(created.task_id);
    expect(body.filename).toBe(`export_${created.task_id}.zip`);
    expect(body.download_url).toContain(`exports/export_${created.task_id}.zip`);
  });

  /* ─────────────────── POST /api/storage/download-batch ──────────────── */

  test('POST /api/storage/download-batch accepts valid paths and dispatches a zip task', async () => {
    const name = uniqueName('batch-valid');
    const uploaded = await apiUploadFile(name, TEST_FILES.image.buffer, TEST_FILES.image.mime);
    createdPaths.push(uploaded.path);

    const res = await postJson('/api/storage/download-batch', { paths: [uploaded.path] });
    expect(res.ok).toBeTruthy();
    const body = await res.json();
    expect(body.message).toContain('Batch export initiated');
    expect(body.task_id).toBeTruthy();
    // Immediate dispatch response: the worker may already have picked it up.
    expect(['PENDING', 'STARTED', 'PROGRESS', 'SUCCESS']).toContain(body.status);
    batchTaskIds.push(body.task_id);

    // Celery knows the task id...
    const taskRes = await fetch(`${API_BASE}/api/tasks/status/${body.task_id}`);
    expect(taskRes.ok).toBeTruthy();
    const taskBody = await taskRes.json();
    expect(taskBody.id).toBe(body.task_id);
    expect(['PENDING', 'STARTED', 'PROGRESS', 'SUCCESS']).toContain(taskBody.state);

    // Zip jobs are not asset exports, but the export status endpoint also
    // surfaces bare Task rows (created by task logging), so accept either
    // the 404 (row not yet created) or a 200 echoing the same task id.
    const exportRes = await fetch(`${API_BASE}/api/export/${body.task_id}`);
    if (exportRes.status === 200) {
      const exportBody = await exportRes.json();
      expect(exportBody.task_id).toBe(body.task_id);
    } else {
      expect(exportRes.status).toBe(404);
    }
  });

  test('POST /api/storage/download-batch rejects an empty path list', async () => {
    const res = await postJson('/api/storage/download-batch', { paths: [] });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(JSON.stringify(body.detail)).toContain('paths');
  });

  test('POST /api/storage/download-batch accepts a missing path for async processing', async () => {
    // The endpoint does no path validation: a bad path is accepted and the
    // worker deals with it later, so the request itself must succeed.
    const res = await postJson('/api/storage/download-batch', {
      paths: [`e2e-missing-${Date.now()}.png`],
    });
    expect(res.ok).toBeTruthy();
    const body = await res.json();
    expect(body.task_id).toBeTruthy();
    expect(body.status).toBe('PENDING');
    batchTaskIds.push(body.task_id);
  });

  /* ───────────────────── FileManager bulk export UI ──────────────────── */

  test('FileManager bulk selection enables Export ZIP and dispatches an export', async ({ page }) => {
    const folder = `e2e-export-ui-${Date.now()}`;
    const fileName = uniqueName('ui');

    const folderRes = await fetch(
      `${API_BASE}/api/storage/create-folder?folder_path=${encodeURIComponent(folder)}`,
      { method: 'POST' },
    );
    expect(folderRes.ok).toBeTruthy();

    const uploaded = await apiUploadFile(
      fileName,
      TEST_FILES.image.buffer,
      TEST_FILES.image.mime,
      folder,
    );
    createdPaths.push(uploaded.path);
    createdPaths.push(`${folder}/`);

    await page.goto('/');
    await navigateToTab(page, 'Media Library');
    await expect(page.getByText('Local S3 Filemanager')).toBeVisible({ timeout: 10000 });

    // Enter the dedicated folder so the selection only contains our file.
    await page.getByText(folder, { exact: false }).first().click();
    await expect(page.getByText(fileName, { exact: false }).first()).toBeVisible({
      timeout: 15000,
    });

    const exportBtn = page.getByTitle('Download selected files as a ZIP archive');
    await expect(exportBtn).toBeDisabled();

    // Select all files in the folder (exactly one) via the header checkbox.
    await page.getByTitle('Select all files').check();
    await expect(exportBtn).toContainText('Export ZIP (1)');
    await expect(exportBtn).toBeEnabled();

    const batchResponse = page.waitForResponse(
      (response) =>
        response.url().includes('/api/storage/download-batch') &&
        response.request().method() === 'POST',
    );
    await exportBtn.click();
    const response = await batchResponse;
    expect(response.ok()).toBeTruthy();
    const dispatched = await response.json();
    expect(dispatched.task_id).toBeTruthy();
    batchTaskIds.push(dispatched.task_id);

    // The dispatched job shows up in the Celery task panel.
    await expect(
      page.getByText('Background Task Engine Tasks (Celery Status)'),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/EXPORT:/)).toBeVisible();
  });
});
