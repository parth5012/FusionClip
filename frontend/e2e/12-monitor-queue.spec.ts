import { test, expect, navigateToTab } from './fixtures';
import type { Page, Route, WebSocketRoute } from '@playwright/test';

/**
 * Suite 12 — Compute Monitor panel & Task Queue dashboard
 *
 * Two surfaces, one theme: they must be honest about what the backend is
 * actually reporting.
 *
 *  - MonitorPanel polls GET /api/colab/metrics every 2s. The backend itself
 *    answers "disconnected" when metrics are older than 10s (settings.py), so
 *    the panel must reset its live gauges when that verdict arrives instead of
 *    keeping a stale "Connected" badge. History sparklines are session-only.
 *  - QueueDashboard reads GET /api/tasks/list + /api/tasks/counts, filters,
 *    paginates, retries failed tasks and renders task lifecycle logs. Its
 *    WebSocket indicator separates "Live" from "Reconnecting...".
 *
 * Most queue states are mocked at the HTTP seam with page.route: a real
 * backend can only be seeded into a few of these states (a task has to fail
 * in a worker to be retryable, for example), and the dashboard is a pure
 * consumer of those responses. The WebSocket is mocked with routeWebSocket so
 * the indicator states are deterministic.
 */

const JSON_HEADERS = { 'access-control-allow-origin': '*' };

async function fulfillJson(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------------------------ */
/*  Compute Monitor                                                    */
/* ------------------------------------------------------------------ */

const CONNECTED_METRICS = {
  status: 'connected' as const,
  metrics: {
    vram_used: 4096,
    vram_total: 8192,
    ram_used: 2048,
    ram_total: 8192,
    cpu_load: 12.5,
    active_task: 'upscale: demo.mp4',
    vram_percent: 50,
    ram_percent: 25,
    updated_at: Math.floor(Date.now() / 1000),
  },
};

const DISCONNECTED_METRICS = { status: 'disconnected' as const, metrics: null };

test.describe('Compute Monitor panel', () => {
  test('monitor shows the disconnected empty state with zeroed gauges', async ({ page }) => {
    await page.route('**/api/colab/metrics', (route) => fulfillJson(route, DISCONNECTED_METRICS));

    await page.goto('/');
    await navigateToTab(page, 'Compute Monitor');

    await expect(page.getByRole('heading', { name: 'Colab Compute Monitor' })).toBeVisible();
    await expect(page.getByText('Disconnected')).toBeVisible();
    // No metrics: every gauge is 0 and every memory readout is a dash.
    await expect(page.getByText('0.0%')).toHaveCount(3);
    await expect(page.getByText('Waiting for data…')).toHaveCount(3);
    await expect(page.getByText('Failed to reach backend metrics endpoint')).toHaveCount(0);
  });

  test('monitor renders live colab metrics and accumulates history samples', async ({ page }) => {
    let metricRequests = 0;
    await page.route('**/api/colab/metrics', async (route) => {
      metricRequests += 1;
      await fulfillJson(route, CONNECTED_METRICS);
    });

    await page.goto('/');
    await navigateToTab(page, 'Compute Monitor');

    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByText('50.0%')).toBeVisible(); // VRAM gauge
    await expect(page.getByText('25.0%')).toBeVisible(); // RAM gauge
    await expect(page.getByText('12.5%').first()).toBeVisible(); // CPU gauge
    // formatGB divides by 1024, so 4096 bytes is labelled 4.0 GB.
    await expect(page.getByText('4.0 / 8.0 GB')).toBeVisible();
    await expect(page.getByText('2.0 / 8.0 GB')).toBeVisible();
    await expect(page.getByText('Active Task')).toBeVisible();
    await expect(page.getByText('upscale: demo.mp4')).toBeVisible();

    // Refresh behaviour: the 2s poll keeps running. One sample cannot draw a
    // sparkline, so polylines appearing proves a second sample landed. The
    // panel renders more than one chart, so assert at least one full set (>=3)
    // rather than an exact count.
    await expect
      .poll(async () => page.locator('svg polyline').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3);
    await expect(page.getByText(/samples · 2s interval/)).toBeVisible();
    expect(metricRequests).toBeGreaterThanOrEqual(3); // monitor polls + header sync

    // Clear resets the session history back to the waiting state.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByText('Waiting for data…')).toHaveCount(3);
  });

  test('monitor drops to disconnected when the backend declares metrics stale', async ({ page }) => {
    // The backend answers "disconnected" once the last notebook report is
    // older than 10s. The panel must show that verdict, not keep the old
    // gauges, and the header's Colab badge must stop claiming the tunnel is up.
    let fresh = true;
    await page.route('**/api/settings', (route) =>
      fulfillJson(route, {
        colab_tunnel_url: 'http://colab.test:8080',
        colab_tunnel_status: 'running',
      }),
    );
    await page.route('**/api/colab/metrics', (route) =>
      fulfillJson(route, fresh ? CONNECTED_METRICS : DISCONNECTED_METRICS),
    );

    await page.goto('/');
    await navigateToTab(page, 'Compute Monitor');

    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(
      page.locator('header [title="Colab Workers Connected: http://colab.test:8080"]'),
    ).toBeVisible();

    fresh = false;
    await expect(page.getByText('Disconnected')).toBeVisible({ timeout: 10_000 });
    // Stale gauges are dropped, not frozen at the last value.
    await expect(page.getByText('50.0%')).toHaveCount(0);
    await expect(page.getByText('4.0 / 8.0 GB')).toHaveCount(0);

    // Header re-reads every 5s: intent alone is not enough, liveness must agree.
    await expect(page.locator('header [title="Google Colab Tunnel Offline"]')).toBeVisible({
      timeout: 12_000,
    });
  });

  test('monitor surfaces an error banner when the metrics endpoint fails', async ({ page }) => {
    await page.route('**/api/colab/metrics', (route) =>
      fulfillJson(route, { detail: 'metrics store down' }, 500),
    );

    await page.goto('/');
    await navigateToTab(page, 'Compute Monitor');

    await expect(page.getByText('Failed to reach backend metrics endpoint')).toBeVisible();
    await expect(page.getByText('Disconnected')).toBeVisible();
    await expect(page.getByText('0.0%')).toHaveCount(3);
  });
});

/* ------------------------------------------------------------------ */
/*  Task Queue dashboard                                               */
/* ------------------------------------------------------------------ */

interface MockTask {
  id: number;
  task_id: string;
  name: string;
  status: string;
  progress: number;
  error: string | null;
  error_type: string | null;
  traceback?: string | null;
  event_count: number;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
}

function mockTask(overrides: Partial<MockTask> & Pick<MockTask, 'task_id'>): MockTask {
  return {
    id: 1,
    name: 'transcode',
    status: 'COMPLETED',
    progress: 100,
    error: null,
    error_type: null,
    event_count: 0,
    retry_count: 0,
    max_retries: 3,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:05:00Z',
    ...overrides,
  };
}

/** Mirrors frontend/src/utils/queue.ts categorizeTaskStatus. */
function statusBucket(status: string): string {
  const upper = status.toUpperCase();
  if (['PROCESSING', 'PROGRESS', 'RUNNING', 'RETRYING'].includes(upper)) return 'running';
  if (['PENDING', 'PENDING_RETRY', 'QUEUED', 'WAITING'].includes(upper)) return 'pending';
  if (['FAILED', 'FAILURE'].includes(upper)) return 'failed';
  if (['COMPLETED', 'SUCCESS'].includes(upper)) return 'completed';
  return 'unknown';
}

/** The status <select> sends the bucket name uppercased (see loadTasks). */
const FILTER_BUCKET: Record<string, string> = {
  PENDING: 'pending',
  PROCESSING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
};

/**
 * Mock GET /api/tasks/list the way the backend implements it:
 * `status` filters by bucket, `type` matches Task.name, `search` matches
 * error/traceback (NOT name), and page/page_size paginate.
 */
async function mockTaskList(
  page: Page,
  getPool: () => MockTask[],
  onRequest?: (url: URL) => void,
): Promise<void> {
  await page.route('**/api/tasks/list*', async (route) => {
    const url = new URL(route.request().url());
    onRequest?.(url);

    let pool = getPool();
    const status = url.searchParams.get('status');
    if (status) pool = pool.filter((t) => statusBucket(t.status) === FILTER_BUCKET[status]);
    const type = url.searchParams.get('type') ?? url.searchParams.get('task_type');
    if (type) pool = pool.filter((t) => t.name === type);
    const search = url.searchParams.get('search');
    if (search) {
      pool = pool.filter(
        (t) => (t.error ?? '').includes(search) || (t.traceback ?? '').includes(search),
      );
    }

    const pageNum = Number(url.searchParams.get('page') ?? 1);
    const pageSize = Number(url.searchParams.get('page_size') ?? 25);
    await fulfillJson(route, {
      tasks: pool.slice((pageNum - 1) * pageSize, pageNum * pageSize),
      total: pool.length,
      page: pageNum,
      page_size: pageSize,
    });
  });
}

async function mockTaskCounts(
  page: Page,
  counts = { running: 0, pending: 0, failed: 0, completed: 0 },
): Promise<void> {
  await page.route('**/api/tasks/counts', (route) => fulfillJson(route, counts));
}

/**
 * Open the queue with the WebSocket mocked open. The dashboard reloads the
 * list on WS open; holding it open (and waiting for "Live") means that reload
 * happens before we interact, so filter/search assertions see a stable last
 * request instead of racing the onopen backfill.
 */
async function openQueue(page: Page): Promise<void> {
  await page.routeWebSocket(/\/api\/ws\/tasks/, () => {
    /* mocked socket: stays open, never talks to a server */
  });
  await page.goto('/');
  await navigateToTab(page, 'Task Queue');
  await expect(page.getByTestId('ws-status')).toHaveText('Live');
}

test.describe('Task Queue dashboard', () => {
  test('queue shows the empty state with zero counts and single-page pagination', async ({ page }) => {
    await mockTaskList(page, () => []);
    await mockTaskCounts(page);
    await openQueue(page);

    await expect(page.getByRole('heading', { name: 'Task Queue' })).toBeVisible();
    await expect(page.getByText('No tasks in queue')).toBeVisible();
    await expect(page.getByTestId('count-cards').getByText('0', { exact: true })).toHaveCount(4);
    await expect(page.getByText('Page 1 of 1 (0 total)')).toBeVisible();
    await expect(page.getByTitle('First page')).toBeDisabled();
    await expect(page.getByTitle('Next page')).toBeDisabled();
  });

  test('queue table renders seeded tasks with counts, statuses, progress and errors', async ({ page }) => {
    const pool = [
      mockTask({
        task_id: 'task-running-1234567890abcdef',
        name: 'video_upscale',
        status: 'PROCESSING',
        progress: 42,
      }),
      mockTask({ task_id: 'task-done-0001', name: 'thumbnail', status: 'COMPLETED', progress: 100 }),
      mockTask({
        task_id: 'task-failed-0001',
        name: 'transcode',
        status: 'FAILED',
        progress: 30,
        error: 'CUDA out of memory while upscaling',
        error_type: 'OOM',
        retry_count: 2,
      }),
    ];
    await mockTaskList(page, () => pool);
    // Counts come from the counts endpoint (all tasks), not from this page.
    await mockTaskCounts(page, { running: 3, pending: 2, failed: 5, completed: 7 });
    await openQueue(page);

    await expect(page.locator('tbody tr')).toHaveCount(3);
    // Long ids are truncated to 16 chars + ellipsis; short ids stay whole.
    await expect(page.getByText('task-running-123...')).toBeVisible();
    await expect(page.getByText('task-done-0001')).toBeVisible();
    // Scope to the table: the status filter <option> also contains "Processing".
    await expect(page.locator('tbody').getByText('PROCESSING', { exact: true })).toBeVisible();
    await expect(page.getByText('42%')).toBeVisible();
    // The failure reason is surfaced in the row, not hidden until expansion.
    await expect(page.getByText('CUDA out of memory while upscaling')).toBeVisible();
    await expect(page.getByText('2/3', { exact: true })).toBeVisible();

    const cards = page.getByTestId('count-cards');
    await expect(cards.getByText('3', { exact: true })).toBeVisible();
    await expect(cards.getByText('2', { exact: true })).toBeVisible();
    await expect(cards.getByText('5', { exact: true })).toBeVisible();
    await expect(cards.getByText('7', { exact: true })).toBeVisible();

    // Only the failed row offers a retry.
    await expect(page.getByTitle('Retry task')).toHaveCount(1);
  });

  test('queue status filter sends the uppercase bucket and narrows the table', async ({ page }) => {
    const pool = [
      mockTask({ task_id: 'queued-alpha', status: 'PENDING', progress: 0 }),
      mockTask({ task_id: 'failed-beta', status: 'FAILED', progress: 10, error: 'beta exploded' }),
      mockTask({ task_id: 'done-gamma', status: 'COMPLETED', progress: 100 }),
    ];
    const requestedStatuses: (string | null)[] = [];
    await mockTaskList(page, () => pool, (url) => requestedStatuses.push(url.searchParams.get('status')));
    await mockTaskCounts(page, { running: 0, pending: 1, failed: 1, completed: 1 });
    await openQueue(page);
    await expect(page.locator('tbody tr')).toHaveCount(3);

    await page.locator('select').first().selectOption('failed');

    await expect.poll(() => requestedStatuses.at(-1)).toBe('FAILED');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.getByText('failed-beta')).toBeVisible();
    await expect(page.getByText('queued-alpha')).toHaveCount(0);
    await expect(page.getByText('Page 1 of 1 (1 total)')).toBeVisible();
  });

  test('queue type filter sends the type param and narrows the table by task name', async ({ page }) => {
    const pool = [
      mockTask({ task_id: 'thumb-one', name: 'thumbnail', status: 'COMPLETED' }),
      mockTask({ task_id: 'transcode-one', name: 'transcode', status: 'COMPLETED' }),
      mockTask({ task_id: 'thumb-two', name: 'thumbnail', status: 'FAILED', error: 'thumb exploded' }),
    ];
    const requestedTypes: (string | null)[] = [];
    await mockTaskList(page, () => pool, (url) =>
      requestedTypes.push(url.searchParams.get('type') ?? url.searchParams.get('task_type')),
    );
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 1, completed: 2 });
    await openQueue(page);
    await expect(page.locator('tbody tr')).toHaveCount(3);

    // The second <select> is the task-type filter (status is the first).
    await page.locator('select').nth(1).selectOption('thumbnail');

    await expect.poll(() => requestedTypes.at(-1)).toBe('thumbnail');
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.getByText('thumb-one')).toBeVisible();
    await expect(page.getByText('thumb-two')).toBeVisible();
    await expect(page.getByText('transcode-one')).toHaveCount(0);
  });

  test('queue search narrows tasks by error text', async ({ page }) => {
    const pool = [
      mockTask({ task_id: 'disk-quota-task', status: 'FAILED', error: 'disk quota exceeded' }),
      mockTask({ task_id: 'other-task', status: 'FAILED', error: 'segmentation fault' }),
    ];
    const searches: (string | null)[] = [];
    await mockTaskList(page, () => pool, (url) => searches.push(url.searchParams.get('search')));
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 2, completed: 0 });
    await openQueue(page);
    await expect(page.locator('tbody tr')).toHaveCount(2);

    await page.getByPlaceholder('Search tasks by name or error...').fill('quota');

    await expect.poll(() => searches.at(-1)).toBe('quota');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.getByText('disk-quota-task')).toBeVisible();
    await expect(page.getByText('other-task')).toHaveCount(0);
  });

  test('queue pagination walks pages and changing page size resets to page one', async ({ page }) => {
    const pool = Array.from({ length: 30 }, (_, i) =>
      mockTask({ task_id: `task-page-${String(i).padStart(2, '0')}`, status: 'COMPLETED' }),
    );
    await mockTaskList(page, () => pool);
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 0, completed: 30 });
    await openQueue(page);

    await expect(page.getByText('Page 1 of 2 (30 total)')).toBeVisible();
    await expect(page.getByTitle('First page')).toBeDisabled();
    await expect(page.getByTitle('Previous page')).toBeDisabled();

    await page.getByTitle('Next page').click();
    await expect(page.getByText('Page 2 of 2 (30 total)')).toBeVisible();
    await expect(page.getByText('task-page-25')).toBeVisible();
    await expect(page.getByTitle('Next page')).toBeDisabled();

    // Rows-per-page change drops back to page 1 (25 would land on page 3).
    await page.locator('select').last().selectOption('10');
    await expect(page.getByText('Page 1 of 3 (30 total)')).toBeVisible();
    await expect(page.getByText('task-page-00')).toBeVisible();
  });

  test('queue retry on a failed task posts the retry and reloads the list', async ({ page }) => {
    let retried = false;
    const retryRequests: string[] = [];
    await mockTaskList(page, () => [
      mockTask({
        task_id: 'task-retry-me',
        status: retried ? 'PROCESSING' : 'FAILED',
        progress: retried ? 5 : 40,
        error: retried ? null : 'worker crashed',
      }),
    ]);
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 1, completed: 0 });
    await page.route('**/api/tasks/*/retry', async (route) => {
      retryRequests.push(route.request().url());
      await new Promise((resolve) => setTimeout(resolve, 600));
      retried = true;
      await fulfillJson(route, { message: 'Task queued for retry', task_id: 'task-retry-me' });
    });
    await openQueue(page);
    // Scope to the table: "failed" also appears in the subtitle, count card and filter option.
    await expect(page.locator('tbody').getByText('FAILED', { exact: true })).toBeVisible();

    await page.getByTitle('Retry task').click();
    // In flight: the action is disabled so it cannot be double-fired.
    await expect(page.getByTitle('Retry task')).toBeDisabled();

    await expect(page.locator('tbody').getByText('PROCESSING', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTitle('Retry task')).toHaveCount(0);
    expect(retryRequests).toHaveLength(1);
    expect(retryRequests[0]).toContain('/api/tasks/task-retry-me/retry');
  });

  test('queue expanded row loads lifecycle events and the traceback viewer', async ({ page }) => {
    const logs = [
      JSON.stringify({
        event: 'started',
        task_name: 'transcode',
        status: 'PROCESSING',
        timestamp: '2026-01-01T00:00:01Z',
      }),
      JSON.stringify({
        event: 'failed',
        error: 'CUDA out of memory',
        error_type: 'OOM',
        traceback: 'Traceback (most recent call last):\n  File "worker.py", line 1\nRuntimeError: boom',
        timestamp: '2026-01-01T00:00:05Z',
      }),
    ].join('\n');
    await mockTaskList(page, () => [
      mockTask({ task_id: 'task-with-logs', status: 'FAILED', error: 'CUDA out of memory', event_count: 2 }),
    ]);
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 1, completed: 0 });
    await page.route('**/api/tasks/*/logs', (route) =>
      fulfillJson(route, { task_id: 'task-with-logs', logs, traceback: null, event_count: 2 }),
    );
    await openQueue(page);

    await page.getByLabel('Toggle details').click();

    await expect(page.getByText('Task Lifecycle Events & Logs')).toBeVisible();
    await expect(page.getByText('(2 events)')).toBeVisible();
    await expect(page.getByText('Task Started')).toBeVisible();
    await expect(page.getByText('Task Failed')).toBeVisible();
    await expect(page.getByText('OOM').first()).toBeVisible();

    // The traceback body is collapsed until the user asks for it.
    await expect(page.getByText(/RuntimeError: boom/)).toHaveCount(0);
    await page.getByRole('button', { name: /Python Stack Trace/ }).click();
    await expect(page.getByText(/RuntimeError: boom/)).toBeVisible();
  });

  test('queue logs error banner offers a retry that recovers', async ({ page }) => {
    let failLogs = true;
    await mockTaskList(page, () => [mockTask({ task_id: 'task-logs-flaky', status: 'FAILED' })]);
    await mockTaskCounts(page, { running: 0, pending: 0, failed: 1, completed: 0 });
    await page.route('**/api/tasks/*/logs', async (route) => {
      if (failLogs) {
        await fulfillJson(route, { detail: 'logs backend down' }, 500);
      } else {
        await fulfillJson(route, {
          task_id: 'task-logs-flaky',
          logs: JSON.stringify({ event: 'failed', error: 'worker exploded' }),
          traceback: null,
          event_count: 1,
        });
      }
    });
    await openQueue(page);

    await page.getByLabel('Toggle details').click();
    await expect(page.getByText(/Failed to fetch task logs/)).toBeVisible();

    failLogs = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();

    await expect(page.getByText('Task Failed')).toBeVisible();
    await expect(page.getByText(/Failed to fetch task logs/)).toHaveCount(0);
  });

  test('queue websocket indicator shows Live then Reconnecting after close', async ({ page }) => {
    await mockTaskList(page, () => []);
    await mockTaskCounts(page);

    // reactStrictMode (next.config.js) double-mounts the queue effect in dev:
    // the first socket is closed by the cleanup and the second becomes the
    // live one. Hold every socket that opens while `hold` is true.
    let hold = true;
    const heldSockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/api\/ws\/tasks/, (ws) => {
      if (!hold) {
        // Reconnect attempts are closed immediately so the indicator stays in
        // the reconnecting state instead of flapping back to Live.
        void ws.close();
        return;
      }
      heldSockets.push(ws);
    });

    await page.goto('/');
    await navigateToTab(page, 'Task Queue');

    const indicator = page.getByTestId('ws-status');
    await expect(indicator).toHaveText('Live');

    hold = false;
    for (const ws of heldSockets) {
      // The strict-mode cleanup already closed all but the live socket.
      try { await ws.close(); } catch { /* already closed */ }
    }
    await expect(indicator).toHaveText(/Reconnecting/);
  });

  test('queue list failure degrades to the empty state without crashing', async ({ page }) => {
    await page.route('**/api/tasks/list*', (route) =>
      fulfillJson(route, { detail: 'database unavailable' }, 500),
    );
    await mockTaskCounts(page);
    await openQueue(page);

    await expect(page.getByRole('heading', { name: 'Task Queue' })).toBeVisible();
    // QueueDashboard stores the list error but does not render a banner for it
    // today; the table falls back to the empty state instead of crashing.
    await expect(page.getByText('No tasks in queue')).toBeVisible();
    await expect(page.getByText('Loading task queue...')).toHaveCount(0);
    await expect(page.getByText('Failed to fetch tasks')).toHaveCount(0);
  });
});
