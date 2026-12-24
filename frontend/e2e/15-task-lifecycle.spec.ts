import {
  test,
  expect,
  API_BASE,
  TEST_FILES,
  apiUploadFile,
  apiDeleteFile,
  apiStartTask,
  apiPollTask,
  navigateToTab,
} from './fixtures';

/**
 * Suite 15 — Task Lifecycle, Queue APIs & Dashboard
 *
 * Covers the task-management surface beyond the basic dispatch/status/WS
 * flow: the paginated task list (shape, status filter, pagination), queue
 * counts, the error-type catalog, GPU health, task logs, retry semantics,
 * and the Task Queue dashboard.
 *
 * A real Task row is seeded by uploading an image: the upload endpoint
 * dispatches `generate_media_embedding` onto the `media.fast` queue, whose
 * Celery boundary signals record "started"/"finished" events in Task.logs.
 * Worker-dependent dispatch tests skip (with a reason) when no Celery
 * worker consumes the default queue.
 *
 * The backend is addressed via E2E_API_URL (fixtures.API_BASE); run against
 * the local stack with E2E_API_URL=http://localhost:8100.
 */

const EMBEDDING_TASK_NAME = 'app.tasks.generate_media_embedding';

interface TaskRow {
  id: number;
  task_id: string;
  name: string;
  status: string;
  progress: number;
  error: string | null;
  error_type: string | null;
  event_count: number;
  retry_count: number;
  max_retries: number;
  created_at: string | null;
  updated_at: string | null;
}

interface TaskListEnvelope {
  tasks: TaskRow[];
  total: number;
  page: number;
  page_size: number;
}

/** Poll an async probe until it returns a non-null value or the deadline passes. */
async function waitFor<T>(
  probe: () => Promise<T | null | undefined>,
  timeoutMs = 30_000,
  intervalMs = 500,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

async function listTasks(
  query: Record<string, string | number> = {},
): Promise<TaskListEnvelope> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  const res = await fetch(`${API_BASE}/api/tasks/list?${params.toString()}`);
  if (!res.ok) throw new Error(`GET /api/tasks/list failed: ${res.status}`);
  return res.json();
}

/** Walk the (filtered) task list pages until the task id is found. */
async function findTask(
  taskId: string,
  query: Record<string, string | number> = {},
  maxPages = 5,
): Promise<TaskRow | null> {
  for (let page = 1; page <= maxPages; page++) {
    const data = await listTasks({ ...query, page, page_size: 200 });
    const row = data.tasks.find((task) => task.task_id === taskId);
    if (row) return row;
    if (page * 200 >= data.total) break;
  }
  return null;
}

test.describe('Task Lifecycle & Queue Dashboard', () => {
  let uploadedPath = '';
  let seededTaskId = '';

  test.beforeAll(async () => {
    const startedAt = new Date(Date.now() - 1000).toISOString();
    const upload = await apiUploadFile(
      `e2e-task-lifecycle-${Date.now()}.png`,
      TEST_FILES.image.buffer,
      TEST_FILES.image.mime,
    );
    uploadedPath = upload.path;

    // The upload dispatches an embedding task on media.fast; wait until its
    // Task row is completed so it can seed logs/retry/dashboard assertions.
    seededTaskId =
      (await waitFor(async () => {
        const data = await listTasks({ page: 1, page_size: 200 });
        const row = data.tasks.find(
          (task) =>
            task.name === EMBEDDING_TASK_NAME &&
            task.status === 'COMPLETED' &&
            (!task.created_at || task.created_at >= startedAt),
        );
        return row ? row.task_id : null;
      }, 30_000)) || '';

    if (!seededTaskId) {
      // Worker may be down: fall back to any historical completed embedding row.
      const fallback = await listTasks({ type: EMBEDDING_TASK_NAME, page: 1, page_size: 50 });
      seededTaskId = fallback.tasks.find((task) => task.status === 'COMPLETED')?.task_id || '';
    }
  });

  test.afterAll(async () => {
    if (!uploadedPath) return;
    try {
      await apiDeleteFile(uploadedPath);
    } catch {
      // best-effort cleanup
    }
  });

  test('task list returns a paginated envelope with the documented task fields', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/list?page=1&page_size=5`);
    expect(res.status).toBe(200);
    const body: TaskListEnvelope = await res.json();

    expect(body.page).toBe(1);
    expect(body.page_size).toBe(5);
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(body.tasks.length).toBeLessThanOrEqual(5);
    expect(typeof body.total).toBe('number');
    expect(body.total).toBeGreaterThanOrEqual(body.tasks.length);

    for (const task of body.tasks) {
      expect(typeof task.id).toBe('number');
      expect(typeof task.task_id).toBe('string');
      expect(task.task_id.length).toBeGreaterThan(0);
      expect(typeof task.name).toBe('string');
      expect(typeof task.status).toBe('string');
      expect(Number.isInteger(task.progress)).toBe(true);
      expect(task.progress).toBeGreaterThanOrEqual(0);
      expect(task.progress).toBeLessThanOrEqual(100);
      expect(Number.isInteger(task.event_count)).toBe(true);
      expect(Number.isInteger(task.retry_count)).toBe(true);
      expect(Number.isInteger(task.max_retries)).toBe(true);
      expect(task.error === null || typeof task.error === 'string').toBe(true);
      expect(task.error_type === null || typeof task.error_type === 'string').toBe(true);
      expect(task.created_at === null || typeof task.created_at === 'string').toBe(true);
      expect(task.updated_at === null || typeof task.updated_at === 'string').toBe(true);
    }
  });

  test('task list status filter only returns tasks in the requested status', async () => {
    const completed = await listTasks({ status: 'completed', page_size: 20 });
    for (const task of completed.tasks) expect(task.status).toBe('COMPLETED');

    const failed = await listTasks({ status: 'failed', page_size: 20 });
    for (const task of failed.tasks) expect(task.status).toBe('FAILED');

    // Unknown statuses are uppercased and match nothing.
    const nonsense = await listTasks({ status: 'not_a_real_status', page_size: 20 });
    expect(nonsense.tasks).toHaveLength(0);
    expect(nonsense.total).toBe(0);
  });

  test('task list pagination splits the newest tasks into distinct pages', async () => {
    const first = await listTasks({ page: 1, page_size: 2 });
    const second = await listTasks({ page: 2, page_size: 2 });

    expect(first.page).toBe(1);
    expect(first.page_size).toBe(2);
    expect(second.page).toBe(2);
    expect(second.page_size).toBe(2);
    expect(first.tasks.length).toBeLessThanOrEqual(2);
    expect(second.tasks.length).toBeLessThanOrEqual(2);

    if (first.total <= 2) {
      expect(second.tasks).toHaveLength(0);
    }

    // Only assert page disjointness when the total did not move between the
    // two requests (other suites may create tasks concurrently).
    if (first.total > 2 && first.total === second.total) {
      expect(second.tasks.length).toBeGreaterThan(0);
      const pageOneIds = new Set(first.tasks.map((task) => task.task_id));
      for (const task of second.tasks) expect(pageOneIds.has(task.task_id)).toBe(false);
    }
  });

  test('task counts endpoint returns the four queue buckets', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/counts`);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(Object.keys(body).sort()).toEqual(['completed', 'failed', 'pending', 'running']);
    for (const key of ['running', 'pending', 'failed', 'completed'] as const) {
      expect(Number.isInteger(body[key])).toBe(true);
      expect(body[key]).toBeGreaterThanOrEqual(0);
    }
    // The seeded embedding task is completed.
    expect(body.completed).toBeGreaterThanOrEqual(1);
  });

  test('task error types endpoint returns the documented categories', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/errors/types`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ error_types: ['OOM', 'timeout', 'validation', 'runtime'] });
  });

  test('gpu health endpoint reports availability, models, and queue metrics', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/gpu/health`);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(['healthy', 'degraded', 'unavailable']).toContain(body.status);
    expect(typeof body.gpu).toBe('object');
    expect(typeof body.gpu.available).toBe('boolean');
    for (const key of ['total_gb', 'free_gb', 'used_gb', 'vram_percent']) {
      expect(typeof body.gpu[key]).toBe('number');
    }
    if (body.gpu.available) {
      expect(['healthy', 'degraded']).toContain(body.status);
    } else {
      expect(body.status).toBe('unavailable');
    }

    expect(typeof body.models).toBe('object');
    const models = body.models as Record<string, any>;
    for (const model of Object.values(models)) {
      expect(typeof model.model_id).toBe('string');
      expect(typeof model.family).toBe('string');
      expect(typeof model.loaded).toBe('boolean');
      expect(typeof model.approx_vram_gb).toBe('number');
    }

    expect(body.queue.queue_name).toBe('media.gpu');
    expect(Number.isInteger(body.queue.depth)).toBe(true);
    expect(body.queue.depth).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(body.queue.active_tasks_total)).toBe(true);
    expect(body.queue.active_tasks_total).toBeGreaterThanOrEqual(0);
  });

  test('task status endpoint reports PENDING for an invalid id instead of 404', async () => {
    const invalidId = `e2e-invalid-task-${Date.now()}`;
    const res = await fetch(`${API_BASE}/api/tasks/status/${invalidId}`);

    // Celery's AsyncResult has no "not found" state, so the endpoint answers
    // 200 with PENDING rather than 404 (documented semantics).
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.id).toBe(invalidId);
    expect(body.state).toBe('PENDING');
    expect(body.info).toBeNull();
  });

  test('task logs endpoint returns 404 for an unknown task id', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/e2e-unknown-${Date.now()}/logs`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.detail).toBe('Task not found');
  });

  test('task retry endpoint returns 404 for an unknown task id', async () => {
    const res = await fetch(`${API_BASE}/api/tasks/e2e-unknown-${Date.now()}/retry`, {
      method: 'POST',
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.detail).toBe('Task not found');
  });

  test('task logs endpoint returns lifecycle events for a real task', async () => {
    test.skip(!seededTaskId, 'No completed task row available to read logs from');

    const res = await fetch(`${API_BASE}/api/tasks/${seededTaskId}/logs`);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.task_id).toBe(seededTaskId);
    expect(typeof body.logs).toBe('string');
    expect(body.event_count).toBeGreaterThanOrEqual(2);
    expect(body.traceback).toBeNull();

    const rawLogs: string = body.logs;
    const events: Array<{ event?: string; task_id?: string; message?: string }> = rawLogs
      .trim()
      .split('\n')
      .filter((line: string) => line.trim().length > 0)
      .map((line: string) => {
        try {
          return JSON.parse(line) as { event?: string; task_id?: string };
        } catch {
          return { event: 'log', message: line };
        }
      });

    expect(body.event_count).toBe(events.length);
    expect(events.some((event) => event.event === 'started')).toBe(true);
    expect(events.some((event) => event.event === 'finished')).toBe(true);
    for (const event of events) {
      expect(typeof event.event).toBe('string');
      if (event.task_id) expect(event.task_id).toBe(seededTaskId);
    }
  });

  test('task retry endpoint rejects a completed task', async () => {
    test.skip(!seededTaskId, 'No completed task row available to retry');

    const res = await fetch(`${API_BASE}/api/tasks/${seededTaskId}/retry`, {
      method: 'POST',
    });

    // Documented behavior: retry is only valid for FAILED / PENDING_RETRY rows.
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.detail).toMatch(/Only failed tasks can be retried|Cannot retry task in/);
  });

  test('dispatched thumbnail task completes and appears in the task list', async () => {
    const { task_id } = await apiStartTask(uploadedPath, 'thumbnail');

    const terminal = await apiPollTask(task_id, 25_000).catch(() => null);
    if (!terminal) {
      // The default Celery queue may have no consumer in this stack; the
      // dispatch itself still has to be visible through the status endpoint.
      const res = await fetch(`${API_BASE}/api/tasks/status/${task_id}`);
      expect(res.ok).toBe(true);
      const body = await res.json();
      expect(['PENDING', 'PROCESSING', 'PROGRESS', 'RETRYING', 'SUCCESS', 'FAILURE']).toContain(body.state);
      test.skip(true, 'Celery worker is not consuming the default queue; task stayed queued');
      return;
    }

    expect(['SUCCESS', 'FAILURE']).toContain(terminal.state);
    const expectedStatus = terminal.state === 'SUCCESS' ? 'COMPLETED' : 'FAILED';
    const row = await waitFor(() => findTask(task_id, { status: expectedStatus }), 20_000);
    expect(row).toBeTruthy();
    expect(row!.task_id).toBe(task_id);
  });

  test('task retry endpoint re-queues a failed task', async () => {
    const missingPath = `e2e-missing-object-${Date.now()}.mp4`;
    const { task_id } = await apiStartTask(missingPath, 'transcode');

    const terminal = await apiPollTask(task_id, 25_000).catch(() => null);
    if (!terminal) {
      test.skip(true, 'Worker did not process the task within the poll window');
      return;
    }
    if (terminal.state !== 'FAILURE') {
      test.skip(true, `Task ended in ${terminal.state}; retry requires a failed task`);
      return;
    }

    const failedRow = await waitFor(() => findTask(task_id, { status: 'FAILED' }), 15_000);
    expect(failedRow).toBeTruthy();
    expect(failedRow!.status).toBe('FAILED');

    const res = await fetch(`${API_BASE}/api/tasks/${task_id}/retry`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(String(body.message).toLowerCase()).toContain('retry');
    // The legacy handler answers {original_task_id, new_task_id}; the newer
    // one answers {task_id}. Accept either shape.
    expect(body.task_id === task_id || body.original_task_id === task_id).toBe(true);
    if (body.retry_count !== undefined) expect(body.retry_count).toBeGreaterThanOrEqual(1);
  });

  test('queue dashboard renders seeded tasks and filters by status', async ({ page }) => {
    test.skip(!seededTaskId, 'No completed task row available to seed the dashboard');

    await page.goto('/');
    await navigateToTab(page, 'Task Queue');

    await expect(page.getByRole('heading', { name: 'Task Queue' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('count-cards')).toBeVisible();
    for (const label of ['Running', 'Pending', 'Failed', 'Completed']) {
      await expect(page.getByTestId('count-cards').getByText(label, { exact: true })).toBeVisible();
    }

    const statusSelect = page.locator('select').filter({ has: page.locator('option[value="failed"]') });
    const pageSizeSelect = page.locator('select').filter({ has: page.locator('option[value="100"]') });

    // Widen the page so the seeded row cannot fall off page 1.
    await pageSizeSelect.selectOption('100');

    const shortId = seededTaskId.substring(0, 16);
    await expect(page.getByText(shortId).first()).toBeVisible({ timeout: 15_000 });

    await statusSelect.selectOption('completed');
    await expect(page.getByText(shortId).first()).toBeVisible({ timeout: 15_000 });

    await statusSelect.selectOption('failed');
    await expect(page.getByText(shortId)).toHaveCount(0, { timeout: 15_000 });
  });
});
