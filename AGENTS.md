## Agent skills

### Issue tracker

Issues and specifications for this repo are tracked in GitHub and managed using the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage states are mapped to five canonical roles (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

The domain documentation follows a single-context layout. See `docs/agents/domain.md`.

## Agent E2E Verification — test like Parth (spin up real stack, test completely)

Do not claim a feature works until you run the real system and exercise the flow.

### Full stack (preferred)
1. Bring up everything: `docker compose up -d --build` (db pgvector, redis, minio, backend FastAPI, worker/celery, frontend Next.js).
2. Confirm health/readiness:
   - frontend: http://localhost:3000
   - backend: http://localhost:8000 (docs/health endpoint as available)
   - minio/redis/postgres containers healthy.
3. Test the changed feature manually end-to-end like Parth would:
   - open frontend, perform the real user flow (upload media, generate/upscale/transcode, settings, task progress, library/search).
   - verify backend API response, worker task state/progress, DB/object-storage side effects, and final output file/result.
   - for websocket/task flows, confirm status updates reach UI.
4. If automated E2E exists, also run it against the running stack: `cd frontend && npx playwright test <spec>` (see `frontend/package.json` scripts like `test:e2e:smoke`).

### Local dev (when not using full docker)
- Backend: `cd backend && uvicorn app.main:app --reload --host 0.0.0.0 --port 8000` (install deps in venv first).
- Worker: `cd backend && celery -A app.core.celery_app worker --loglevel=info -P solo` (Windows) or default pool on Linux.
- Frontend: `cd frontend && npm run dev`.

### Blockers / honesty
- Backend ML deps are heavy (`torch/diffusers/gfpgan` etc.) and may not be installed; Docker image build can be large/slow. If blocked, report exact blocker (missing venv/image/deps/GPU/model), do not fake PASS.
- Never expose secrets; use local `.env`/docker defaults.

### Device / emulator rule
- No Android emulator flow in this project normally. If any mobile/emulator verification is needed, NEVER spawn Android emulator/ADB on a Debian/low-RAM worker; use Parth's laptop `DESKTOP-IJO3ROS` (T3 env `0f8b5665-9725-4688-948d-a35d93fddeb9`) via T3 `device_open` + `agent-device` CLI.

### Evidence before "done"
- Show commands run, service health, the exact flow exercised, pass/fail, and artifact/screenshot/log paths.
