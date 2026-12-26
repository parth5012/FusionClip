import {
  test,
  expect,
  API_BASE,
  WS_URL,
  apiConfigureTunnel,
  apiGetSettings,
  navigateToTab,
} from './fixtures';

/**
 * Suite 17 — Colab Compute Bridge
 *
 * Covers the HTTP + WebSocket contract the Google Colab notebook worker uses to
 * report GPU/CPU metrics and task progress, plus the tunnel settings store and
 * the Compute Monitor surface that renders the reported metrics.
 *
 * The bridge authenticates with the shared FUSIONCLIP_SECRET_KEY (see
 * backend/app/routers/settings.py `verify_colab_token`). The token is read from
 * the environment with the documented development default as fallback.
 */

const COLAB_TOKEN =
  process.env.E2E_FUSIONCLIP_SECRET_KEY ??
  process.env.FUSIONCLIP_SECRET_KEY ??
  'fusionclip-dev-insecure-key-change-me';

const COLAB_HTTP = `${API_BASE}/api/colab`;
const COLAB_WS_URL = `${API_BASE.replace(/^http/, 'ws')}/api/ws/colab`;

function colabQuery(): string {
  return `token=${encodeURIComponent(COLAB_TOKEN)}`;
}

interface ColabMetricsBody {
  status: 'connected' | 'disconnected';
  metrics: null | {
    vram_used: number;
    vram_total: number;
    ram_used: number;
    ram_total: number;
    cpu_load: number;
    active_task: string | null;
    vram_percent: number;
    ram_percent: number;
    updated_at: number;
  };
}

/** POST a notebook metrics report through the bridge endpoint. */
async function postMetrics(
  payload: Record<string, unknown>,
  token: string | null = COLAB_TOKEN,
): Promise<Response> {
  const query = token === null ? '' : `?token=${encodeURIComponent(token)}`;
  return fetch(`${COLAB_HTTP}/metrics${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function getMetrics(): Promise<ColabMetricsBody> {
  const res = await fetch(`${COLAB_HTTP}/metrics`);
  expect(res.ok).toBeTruthy();
  return res.json();
}

/** Snapshot the tunnel settings so a test can restore them (tests share one backend). */
async function snapshotTunnel(): Promise<{ url: string; status: string }> {
  const settings = await apiGetSettings();
  return {
    url: settings.colab_tunnel_url ?? '',
    status: settings.colab_tunnel_status ?? 'disconnected',
  };
}

async function restoreTunnel(snapshot: { url: string; status: string }): Promise<void> {
  await apiConfigureTunnel(snapshot.url, snapshot.status);
}

/** POST a bridge task update and return the HTTP response. */
async function postTaskUpdate(payload: Record<string, unknown>): Promise<Response> {
  return fetch(`${COLAB_HTTP}/tasks/update?${colabQuery()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

test.describe('Colab Compute Bridge', () => {
  // POST /api/colab/metrics sets Redis `colab:connected=true` with no expiry,
  // and generation endpoints dispatch to the notebook while it is set. Close
  // a bridge socket at the end so the disconnect handler clears the flag and
  // later suites are not poisoned (observed: tts/audio hanging 60s).
  test.afterAll(async () => {
    const ws = new WebSocket(`${COLAB_WS_URL}?${colabQuery()}`);
    await new Promise<void>((resolve) => {
      ws.onopen = () => resolve();
      ws.onerror = () => resolve();
      setTimeout(resolve, 3_000);
    });
    ws.close();
    // Give the server-side disconnect handler a moment to run.
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  test('POST /api/colab/metrics stores a notebook report that GET returns as connected', async () => {
    const payload = {
      vram_used: 4096,
      vram_total: 16384,
      ram_used: 8192,
      ram_total: 32768,
      cpu_load: 42.5,
      active_task: 'e2e-metrics-roundtrip',
    };

    const res = await postMetrics(payload);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'SUCCESS' });

    const body = await getMetrics();
    expect(body.status).toBe('connected');
    expect(body.metrics).toMatchObject(payload);
    // Derived percentages are computed server-side from used/total.
    expect(body.metrics?.vram_percent).toBeCloseTo(25, 5);
    expect(body.metrics?.ram_percent).toBeCloseTo(25, 5);
    expect(typeof body.metrics?.updated_at).toBe('number');
  });

  test('POST /api/colab/metrics rejects missing fields and non-numeric values', async () => {
    const missing = await postMetrics({ vram_used: 1 });
    expect(missing.status).toBe(422);
    const missingDetail = await missing.json();
    expect(Array.isArray(missingDetail.detail)).toBeTruthy();
    const missingFields = missingDetail.detail.map((d: { loc: string[] }) => d.loc.join('.'));
    expect(missingFields).toEqual(
      expect.arrayContaining(['body.vram_total', 'body.ram_used', 'body.ram_total', 'body.cpu_load']),
    );

    const badType = await postMetrics({
      vram_used: 'lots',
      vram_total: 2,
      ram_used: 1,
      ram_total: 2,
      cpu_load: 0.5,
    });
    expect(badType.status).toBe(422);
  });

  test('POST /api/colab/metrics without the bridge token returns 401', async () => {
    const payload = {
      vram_used: 1,
      vram_total: 2,
      ram_used: 1,
      ram_total: 2,
      cpu_load: 0.5,
    };
    const noToken = await postMetrics(payload, null);
    expect(noToken.status).toBe(401);

    const wrongToken = await postMetrics(payload, 'definitely-wrong-token');
    expect(wrongToken.status).toBe(401);
  });

  test('GET /api/colab/metrics reports disconnected once a report is older than 10s', async () => {
    const res = await postMetrics({
      vram_used: 1024,
      vram_total: 2048,
      ram_used: 512,
      ram_total: 1024,
      cpu_load: 5,
      active_task: 'e2e-staleness',
    });
    expect(res.ok).toBeTruthy();
    expect((await getMetrics()).status).toBe('connected');

    // The backend marks a report stale after 10 seconds without a new one.
    await new Promise((resolve) => setTimeout(resolve, 11_000));

    const stale = await getMetrics();
    expect(stale.status).toBe('disconnected');
    expect(stale.metrics).toBeNull();
  });

  test('GET /api/colab/tasks/pending returns the empty queue shape', async () => {
    // The pending list is shared server state: an earlier suite that talked
    // to generation endpoints while a notebook was "connected" may have left
    // a dispatch queued. Drain stale items (GET pops one) until empty, then
    // assert the empty shape.
    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${COLAB_HTTP}/tasks/pending?${colabQuery()}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      if (body.task === null) break;
      if (i === 19) throw new Error('colab pending queue never drained');
    }
    const res = await fetch(`${COLAB_HTTP}/tasks/pending?${colabQuery()}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task: null });
  });

  test('Colab task endpoints reject requests without the bridge token', async () => {
    const pending = await fetch(`${COLAB_HTTP}/tasks/pending`);
    expect(pending.status).toBe(401);

    const update = await fetch(`${COLAB_HTTP}/tasks/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 'e2e-no-token', status: 'PROCESSING', progress: 1 }),
    });
    expect(update.status).toBe(401);
  });

  test('POST /api/colab/tasks/update for an unknown task id succeeds without creating a task row', async () => {
    const taskId = `e2e-colab-unknown-${Date.now()}`;

    const res = await postTaskUpdate({
      task_id: taskId,
      status: 'COMPLETED',
      progress: 100,
      output: { url: 'http://example.invalid/e2e-output.mp4' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'SUCCESS' });

    // No Task row exists for that id, so the logs endpoint still 404s.
    const logs = await fetch(`${API_BASE}/api/tasks/${taskId}/logs`);
    expect(logs.status).toBe(404);
  });

  test('POST /api/colab/tasks/update relays progress and failure to the task websocket', async ({
    page,
  }) => {
    const taskId = `e2e-colab-relay-${Date.now()}`;

    await page.goto('/');
    await page.evaluate((wsUrl: string) => {
      const w = window as unknown as {
        __e2eTaskUpdates: unknown[];
        __e2eTaskWs: WebSocket;
      };
      w.__e2eTaskUpdates = [];
      w.__e2eTaskWs = new WebSocket(wsUrl);
      w.__e2eTaskWs.onmessage = (event: MessageEvent) => {
        w.__e2eTaskUpdates.push(JSON.parse(event.data));
      };
    }, WS_URL);

    await expect
      .poll(() => page.evaluate(() => (window as any).__e2eTaskWs?.readyState as number), {
        timeout: 10_000,
      })
      .toBe(1); // WebSocket.OPEN

    const progress = await postTaskUpdate({ task_id: taskId, status: 'PROCESSING', progress: 37 });
    expect(progress.status).toBe(200);

    const failed = await postTaskUpdate({
      task_id: taskId,
      status: 'FAILED',
      progress: 90,
      error: 'e2e-colab-boom',
    });
    expect(failed.status).toBe(200);

    await expect
      .poll(
        () =>
          page.evaluate(
            (id: string) =>
              ((window as any).__e2eTaskUpdates as Array<{ task_id: string }>).filter(
                (m) => m.task_id === id,
              ).length,
            taskId,
          ),
        { timeout: 10_000 },
      )
      .toBe(2);

    const updates = await page.evaluate(
      (id: string) =>
        ((window as any).__e2eTaskUpdates as Array<Record<string, unknown>>).filter(
          (m) => m.task_id === id,
        ),
      taskId,
    );
    expect(updates[0]).toMatchObject({ task_id: taskId, status: 'PROCESSING', progress: 37 });
    // A FAILED update always reports progress 0 regardless of the sent value.
    expect(updates[1]).toMatchObject({
      task_id: taskId,
      status: 'FAILED',
      progress: 0,
      error: 'e2e-colab-boom',
    });

    await page.evaluate(() => (window as any).__e2eTaskWs?.close());
  });

  test('ws/colab accepts an authenticated bridge, ingests metrics, and flips tunnel status on close', async ({
    page,
  }) => {
    const snapshot = await snapshotTunnel();
    try {
      await page.goto('/');

      const opened = await page.evaluate(
        async ({ wsUrl, token }: { wsUrl: string; token: string }) => {
          return new Promise<boolean>((resolve) => {
            const w = window as unknown as { __e2eColabWs: WebSocket };
            const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
            w.__e2eColabWs = ws;
            const timer = setTimeout(() => resolve(false), 5000);
            ws.onopen = () => {
              clearTimeout(timer);
              // The bridge expects JSON frames; a metrics frame is the handshake.
              ws.send(
                JSON.stringify({
                  type: 'metrics',
                  vram_used: 6000,
                  vram_total: 12000,
                  ram_used: 4,
                  ram_total: 8,
                  cpu_load: 12.5,
                  active_task: 'e2e-colab-bridge',
                }),
              );
              resolve(true);
            };
            ws.onerror = () => {
              clearTimeout(timer);
              resolve(false);
            };
          });
        },
        { wsUrl: COLAB_WS_URL, token: COLAB_TOKEN },
      );
      expect(opened).toBeTruthy();

      // The frame sent over the socket is persisted for GET /api/colab/metrics.
      await expect
        .poll(async () => (await getMetrics()).metrics?.active_task, { timeout: 10_000 })
        .toBe('e2e-colab-bridge');

      // An open bridge marks the tunnel intent as running...
      await expect
        .poll(() => apiGetSettings().then((s) => s.colab_tunnel_status), { timeout: 10_000 })
        .toBe('running');

      await page.evaluate(() => (window as any).__e2eColabWs.close());

      // ...and a closed bridge writes the disconnected intent back.
      await expect
        .poll(() => apiGetSettings().then((s) => s.colab_tunnel_status), { timeout: 10_000 })
        .toBe('disconnected');
    } finally {
      await restoreTunnel(snapshot);
    }
  });

  test('ws/colab refuses a connection with an invalid token', async ({ page }) => {
    await page.goto('/');

    const result = await page.evaluate(
      async ({ wsUrl, token }: { wsUrl: string; token: string }) => {
        return new Promise<{ opened: boolean; closed: boolean }>((resolve) => {
          const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
          let opened = false;
          const timer = setTimeout(() => resolve({ opened, closed: false }), 5000);
          ws.onopen = () => {
            opened = true;
            ws.close();
          };
          ws.onclose = () => {
            clearTimeout(timer);
            resolve({ opened, closed: true });
          };
        });
      },
      { wsUrl: COLAB_WS_URL, token: 'definitely-not-the-bridge-token' },
    );

    expect(result.opened).toBe(false);
    expect(result.closed).toBe(true);
  });

  test('ws/colab sends error frame on malformed message and disconnects cleanly on close', async ({
    page,
  }) => {
    const snapshot = await snapshotTunnel();
    try {
      await page.goto('/');

      const result = await page.evaluate(
        async ({ wsUrl, token }: { wsUrl: string; token: string }) => {
          return new Promise<{ opened: boolean; errorFrame: unknown; stayedOpen: boolean }>((resolve) => {
            const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
            let opened = false;
            const timer = setTimeout(() => {
              ws.close();
              resolve({ opened, errorFrame: null, stayedOpen: false });
            }, 8000);
            ws.onopen = () => {
              opened = true;
              ws.send('this is not json');
            };
            ws.onmessage = (evt) => {
              clearTimeout(timer);
              const stayedOpen = ws.readyState === WebSocket.OPEN;
              let errorFrame: unknown = evt.data;
              try {
                errorFrame = JSON.parse(String(evt.data));
              } catch {
                // leave raw string
              }
              ws.close();
              resolve({ opened, errorFrame, stayedOpen });
            };
            ws.onclose = () => {
              clearTimeout(timer);
              resolve({ opened, errorFrame: null, stayedOpen: false });
            };
          });
        },
        { wsUrl: COLAB_WS_URL, token: COLAB_TOKEN },
      );

      expect(result.opened).toBe(true);
      expect(result.stayedOpen).toBe(true);
      expect(result.errorFrame).toEqual({ type: 'error', detail: 'Invalid JSON frame' });

      await expect
        .poll(() => apiGetSettings().then((s) => s.colab_tunnel_status), { timeout: 10_000 })
        .toBe('disconnected');
    } finally {
      await restoreTunnel(snapshot);
    }
  });

  test('POST /api/colab/tunnel persists URL and status that GET /api/settings reflects', async () => {
    const snapshot = await snapshotTunnel();
    const tunnelUrl = 'https://e2e-transition.trycloudflare.com';
    try {
      const running = await apiConfigureTunnel(tunnelUrl, 'running');
      expect(running).toMatchObject({
        status: 'SUCCESS',
        colab_url: tunnelUrl,
        colab_status: 'running',
      });
      await expect
        .poll(
          () =>
            apiGetSettings().then((s) => ({
              url: s.colab_tunnel_url,
              status: s.colab_tunnel_status,
            })),
          { timeout: 10_000 },
        )
        .toEqual({ url: tunnelUrl, status: 'running' });

      await apiConfigureTunnel(tunnelUrl, 'disconnected');
      await expect
        .poll(
          () =>
            apiGetSettings().then((s) => ({
              url: s.colab_tunnel_url,
              status: s.colab_tunnel_status,
            })),
          { timeout: 10_000 },
        )
        .toEqual({ url: tunnelUrl, status: 'disconnected' });
    } finally {
      await restoreTunnel(snapshot);
    }
  });

  test('POST /api/colab/tunnel stores trycloudflare, ngrok and garbage URLs verbatim', async () => {
    const snapshot = await snapshotTunnel();
    const urls = [
      'https://random-words-1234.trycloudflare.com',
      'https://abcd-1234.ngrok-free.app',
      'not a url at all',
    ];
    try {
      // The backend performs no URL validation (see the excluded situation in
      // the manifest); whatever the operator pastes is persisted verbatim.
      for (const url of urls) {
        const body = await apiConfigureTunnel(url, 'disconnected');
        expect(body.colab_url).toBe(url);
        const settings = await apiGetSettings();
        expect(settings.colab_tunnel_url).toBe(url);
      }
    } finally {
      await restoreTunnel(snapshot);
    }
  });

  test('Monitor panel shows Colab metrics posted by the notebook', async ({ page }) => {
    const snapshot = await snapshotTunnel();
    try {
      await page.goto('/');
      await navigateToTab(page, 'Compute Monitor');

      const main = page.locator('main');
      await expect(main.getByText('Colab Compute Monitor')).toBeVisible({ timeout: 10_000 });

      const activeTask = `e2e-monitor-${Date.now()}`;
      const res = await postMetrics({
        vram_used: 3584,
        vram_total: 15360,
        ram_used: 2048,
        ram_total: 8192,
        cpu_load: 33.5,
        active_task: activeTask,
      });
      expect(res.ok).toBeTruthy();

      // The panel polls GET /api/colab/metrics every 2s and renders the report.
      await expect(main.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(main.getByText(activeTask)).toBeVisible({ timeout: 10_000 });
      await expect(main.getByText('3.5 / 15.0 GB')).toBeVisible();
      await expect(main.getByText('33.5%').first()).toBeVisible();
    } finally {
      await restoreTunnel(snapshot);
    }
  });
});
