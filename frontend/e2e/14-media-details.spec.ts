import {
  test,
  expect,
  API_BASE,
  TEST_FILES,
  apiUploadFile,
  apiDeleteFile,
  navigateToTab,
} from './fixtures';

/**
 * Suite 14 — Media Asset Details: tags, subtitles, embeddings backfill
 *
 * Exercises the per-asset detail endpoints that hang off a media asset:
 *   - global tag CRUD            (/api/tags)
 *   - per-asset tag management   (/api/media/{id}/tags)
 *   - subtitle tracks (#109)     (/api/media/{id}/subtitles*)
 *   - embeddings backfill        (/api/media/backfill-embeddings)
 *   - the CatalogPanel tag-filter UI
 *
 * Every test seeds its own asset through the REST upload API and is
 * independent: names are unique per test and afterEach removes the tags,
 * subtitle tracks and S3 objects it created (media_asset rows have no DELETE
 * endpoint, so the DB rows remain, matching the rest of the suite).
 */

const UNKNOWN_ID = 2_000_000_000;

type FixtureFile = { name: string; buffer: Buffer; mime: string };
type UploadedAsset = { id: number; title: string; filePath: string };

let prefix: string;
let uploadSeq: number;
let uploadedPaths: string[];
let trackRefs: { assetId: number; trackId: number }[];

/** Unique name scoped to the current test, so parallel/previous runs never collide. */
function uniqueName(base: string): string {
  return `${prefix}-${base}`.toLowerCase();
}

/** Upload a fixture file and resolve the MediaAsset row the backend created for it. */
async function uploadAsset(fixture: FixtureFile): Promise<UploadedAsset> {
  const name = `${uniqueName(`seed-${uploadSeq++}`)}-${fixture.name}`;
  const uploaded = await apiUploadFile(name, fixture.buffer, fixture.mime);
  uploadedPaths.push(uploaded.path);

  const res = await fetch(`${API_BASE}/api/media`);
  expect(res.ok).toBeTruthy();
  const catalog: any[] = await res.json();
  const asset = catalog.find((a) => a.file_path === uploaded.path);
  expect(asset).toBeTruthy();
  return { id: asset.id, title: asset.title, filePath: uploaded.path };
}

async function postTag(name: string): Promise<Response> {
  return fetch(`${API_BASE}/api/tags`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

async function addTagToAsset(assetId: number, name: string): Promise<Response> {
  return fetch(`${API_BASE}/api/media/${assetId}/tags`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

async function setAssetTags(assetId: number, tags: string[]): Promise<Response> {
  return fetch(`${API_BASE}/api/media/${assetId}/tags`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags }),
  });
}

async function getAssetTags(assetId: number): Promise<any[]> {
  const res = await fetch(`${API_BASE}/api/media/${assetId}/tags`);
  expect(res.ok).toBeTruthy();
  return res.json();
}

async function uploadSubtitle(
  assetId: number,
  filename: string,
  content: string,
  fields: { label?: string; language?: string } = {},
): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  if (fields.label !== undefined) form.append('label', fields.label);
  if (fields.language !== undefined) form.append('language', fields.language);
  return fetch(`${API_BASE}/api/media/${assetId}/subtitles`, {
    method: 'POST',
    body: form,
  });
}

async function listSubtitles(assetId: number): Promise<any[]> {
  const res = await fetch(`${API_BASE}/api/media/${assetId}/subtitles`);
  expect(res.ok).toBeTruthy();
  return res.json();
}

const VTT_SAMPLE = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello from e2e\n';

test.beforeEach(() => {
  prefix = `e2e-md-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  uploadSeq = 0;
  uploadedPaths = [];
  trackRefs = [];
});

test.afterEach(async () => {
  for (const t of trackRefs) {
    await fetch(`${API_BASE}/api/media/${t.assetId}/subtitles/${t.trackId}`, {
      method: 'DELETE',
    }).catch(() => {});
  }
  // Delete every tag created by this test, including ones created implicitly
  // by PUT /api/media/{id}/tags or the UI inline "Add tag" flow.
  try {
    const res = await fetch(`${API_BASE}/api/tags`);
    const tags: any[] = await res.json();
    for (const tag of tags) {
      if (String(tag.name).toLowerCase().startsWith(prefix)) {
        await fetch(`${API_BASE}/api/tags/${tag.id}`, { method: 'DELETE' });
      }
    }
  } catch {
    /* best-effort cleanup */
  }
  for (const path of uploadedPaths) {
    await apiDeleteFile(path).catch(() => {});
  }
});

test.describe('Media Details & Tag Management', () => {
  /* ---------------------------------------------------------------- */
  /*  Global tag CRUD                                                 */
  /* ---------------------------------------------------------------- */

  test('tag lifecycle: create, list, and delete a tag', async () => {
    const tagName = uniqueName('lifecycle');

    const createRes = await postTag(tagName);
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.name).toBe(tagName);
    expect(typeof created.id).toBe('number');

    const listRes = await fetch(`${API_BASE}/api/tags`);
    expect(listRes.ok).toBeTruthy();
    const tags: any[] = await listRes.json();
    expect(Array.isArray(tags)).toBeTruthy();
    expect(tags.map((t) => t.id)).toContain(created.id);

    const deleteRes = await fetch(`${API_BASE}/api/tags/${created.id}`, { method: 'DELETE' });
    expect(deleteRes.ok).toBeTruthy();
    const deleted = await deleteRes.json();
    expect(deleted.id).toBe(created.id);

    const after: any[] = await (await fetch(`${API_BASE}/api/tags`)).json();
    expect(after.map((t) => t.id)).not.toContain(created.id);
  });

  test('duplicate tag names resolve to the same tag id (case-insensitive)', async () => {
    const tagName = uniqueName('dupe');

    const firstRes = await postTag(tagName);
    expect(firstRes.status).toBe(201);
    const first = await firstRes.json();

    const secondRes = await postTag(tagName.toUpperCase());
    expect(secondRes.status).toBe(201);
    const second = await secondRes.json();
    expect(second.id).toBe(first.id);

    const tags: any[] = await (await fetch(`${API_BASE}/api/tags`)).json();
    const matching = tags.filter((t) => String(t.name).toLowerCase() === tagName);
    expect(matching).toHaveLength(1);
  });

  test('invalid tag names are rejected and deleting an unknown tag returns 404', async () => {
    const emptyRes = await postTag('');
    expect(emptyRes.status).toBe(422); // pydantic min_length

    const whitespaceRes = await postTag('   ');
    expect(whitespaceRes.status).toBe(400);
    const whitespaceBody = await whitespaceRes.json();
    expect(String(whitespaceBody.detail).toLowerCase()).toContain('empty');

    const commaRes = await postTag(`${uniqueName('a')},${uniqueName('b')}`);
    expect(commaRes.status).toBe(422); // TagName pattern rejects commas

    const unknownDelete = await fetch(`${API_BASE}/api/tags/${UNKNOWN_ID}`, { method: 'DELETE' });
    expect(unknownDelete.status).toBe(404);
  });

  /* ---------------------------------------------------------------- */
  /*  Per-asset tags                                                  */
  /* ---------------------------------------------------------------- */

  test('assign, list, and unassign a tag on an asset', async () => {
    const asset = await uploadAsset(TEST_FILES.image);
    const tagName = uniqueName('assign');

    const addRes = await addTagToAsset(asset.id, tagName);
    expect(addRes.status).toBe(201);
    const added = await addRes.json();
    expect(added.asset_id).toBe(asset.id);
    expect(added.tags.map((t: any) => t.name)).toContain(tagName);

    const assetTags = await getAssetTags(asset.id);
    const assigned = assetTags.find((t) => t.name === tagName);
    expect(assigned).toBeTruthy();

    // Adding the same tag again is idempotent.
    const againRes = await addTagToAsset(asset.id, tagName);
    expect(againRes.status).toBe(201);
    const again = await againRes.json();
    expect(again.tags.filter((t: any) => t.name === tagName)).toHaveLength(1);

    const removeRes = await fetch(
      `${API_BASE}/api/media/${asset.id}/tags/${assigned.id}`,
      { method: 'DELETE' },
    );
    expect(removeRes.ok).toBeTruthy();
    const removed = await removeRes.json();
    expect(removed.tag_id).toBe(assigned.id);
    expect(removed.tags.map((t: any) => t.name)).not.toContain(tagName);

    const finalTags = await getAssetTags(asset.id);
    expect(finalTags.map((t) => t.name)).not.toContain(tagName);
  });

  test('PUT replaces all tags on an asset', async () => {
    const asset = await uploadAsset(TEST_FILES.image);
    const tagA = uniqueName('put-a');
    const tagB = uniqueName('put-b');
    const tagC = uniqueName('put-c');

    const firstRes = await setAssetTags(asset.id, [tagA, tagB, tagA.toUpperCase()]);
    expect(firstRes.ok).toBeTruthy();
    const first = await firstRes.json();
    expect(first.asset_id).toBe(asset.id);
    // Case-insensitive de-duplication: only two tags survive.
    expect(first.tags.map((t: any) => t.name).sort()).toEqual([tagA, tagB].sort());

    const secondRes = await setAssetTags(asset.id, [tagC]);
    expect(secondRes.ok).toBeTruthy();
    const second = await secondRes.json();
    expect(second.tags.map((t: any) => t.name)).toEqual([tagC]);

    const persisted = await getAssetTags(asset.id);
    expect(persisted.map((t) => t.name)).toEqual([tagC]);

    // Empty list clears every tag.
    const clearRes = await setAssetTags(asset.id, []);
    expect(clearRes.ok).toBeTruthy();
    expect(await getAssetTags(asset.id)).toEqual([]);
  });

  test('tag endpoints return 404 for an unknown asset id', async () => {
    expect((await fetch(`${API_BASE}/api/media/${UNKNOWN_ID}/tags`)).status).toBe(404);
    expect((await addTagToAsset(UNKNOWN_ID, uniqueName('ghost'))).status).toBe(404);
    expect(
      (await fetch(`${API_BASE}/api/media/${UNKNOWN_ID}/tags/1`, { method: 'DELETE' })).status,
    ).toBe(404);
    expect((await setAssetTags(UNKNOWN_ID, [])).status).toBe(404);
  });

  /* ---------------------------------------------------------------- */
  /*  Subtitle tracks (#109)                                          */
  /* ---------------------------------------------------------------- */

  test('subtitle list is empty for a freshly uploaded asset', async () => {
    const asset = await uploadAsset(TEST_FILES.image);
    expect(await listSubtitles(asset.id)).toEqual([]);
  });

  test('WebVTT sidecar upload roundtrips content and can be deleted', async () => {
    const asset = await uploadAsset(TEST_FILES.image);

    const upRes = await uploadSubtitle(asset.id, 'captions.vtt', VTT_SAMPLE, {
      label: 'English',
      language: 'en',
    });
    expect(upRes.ok).toBeTruthy();
    const track = await upRes.json();
    trackRefs.push({ assetId: asset.id, trackId: track.id });
    expect(track.asset_id).toBe(asset.id);
    expect(track.label).toBe('English');
    expect(track.language).toBe('en');
    expect(track.format).toBe('vtt');
    expect(track.track_type).toBe('sidecar');
    expect(track.url).toBe(`/api/media/${asset.id}/subtitles/${track.id}/content`);

    // Label falls back to the filename stem when omitted.
    const defaultRes = await uploadSubtitle(asset.id, 'auto_label.vtt', VTT_SAMPLE);
    expect(defaultRes.ok).toBeTruthy();
    const defaultTrack = await defaultRes.json();
    trackRefs.push({ assetId: asset.id, trackId: defaultTrack.id });
    expect(defaultTrack.label).toBe('auto_label');

    const listed = await listSubtitles(asset.id);
    expect(listed.map((t) => t.id)).toEqual(
      expect.arrayContaining([track.id, defaultTrack.id]),
    );

    const contentRes = await fetch(
      `${API_BASE}/api/media/${asset.id}/subtitles/${track.id}/content`,
    );
    expect(contentRes.ok).toBeTruthy();
    expect(contentRes.headers.get('content-type') || '').toContain('text/vtt');
    const content = await contentRes.text();
    expect(content).toContain('WEBVTT');
    expect(content).toContain('Hello from e2e');

    const deleteRes = await fetch(
      `${API_BASE}/api/media/${asset.id}/subtitles/${track.id}`,
      { method: 'DELETE' },
    );
    expect(deleteRes.ok).toBeTruthy();
    const remaining = await listSubtitles(asset.id);
    expect(remaining.map((t) => t.id)).not.toContain(track.id);
    expect(remaining.map((t) => t.id)).toContain(defaultTrack.id);
  });

  test('SRT sidecar upload is converted to WebVTT', async () => {
    const asset = await uploadAsset(TEST_FILES.image);
    const srt =
      '1\n00:00:01,000 --> 00:00:02,000\nFirst line\n\n2\n00:00:03,500 --> 00:00:04,500\nSecond line\n';

    const upRes = await uploadSubtitle(asset.id, 'movie.srt', srt);
    expect(upRes.ok).toBeTruthy();
    const track = await upRes.json();
    trackRefs.push({ assetId: asset.id, trackId: track.id });
    expect(track.format).toBe('vtt');

    const contentRes = await fetch(
      `${API_BASE}/api/media/${asset.id}/subtitles/${track.id}/content`,
    );
    expect(contentRes.ok).toBeTruthy();
    const content = await contentRes.text();
    expect(content.startsWith('WEBVTT')).toBeTruthy();
    expect(content).toContain('00:00:01.000 --> 00:00:02.000');
    expect(content).toContain('Second line');
  });

  test('invalid subtitle uploads are rejected with 400', async () => {
    const asset = await uploadAsset(TEST_FILES.image);

    const txtRes = await uploadSubtitle(asset.id, 'notes.txt', 'plain text, not subtitles');
    expect(txtRes.status).toBe(400);
    expect(String((await txtRes.json()).detail)).toContain('Only .vtt and .srt');

    const badVttRes = await uploadSubtitle(asset.id, 'broken.vtt', 'this is not a webvtt file');
    expect(badVttRes.status).toBe(400);
    expect(String((await badVttRes.json()).detail)).toContain('WEBVTT');

    const badSrtRes = await uploadSubtitle(asset.id, 'broken.srt', 'no timing cues here');
    expect(badSrtRes.status).toBe(400);

    const emptyRes = await uploadSubtitle(asset.id, 'empty.vtt', '   ');
    expect(emptyRes.status).toBe(400);

    // Nothing was persisted for the rejected uploads.
    expect(await listSubtitles(asset.id)).toEqual([]);
  });

  test('subtitle endpoints return 404 for unknown asset and track', async () => {
    expect((await fetch(`${API_BASE}/api/media/${UNKNOWN_ID}/subtitles`)).status).toBe(404);
    expect((await uploadSubtitle(UNKNOWN_ID, 'x.vtt', VTT_SAMPLE)).status).toBe(404);
    expect(
      (await fetch(`${API_BASE}/api/media/${UNKNOWN_ID}/subtitles/extract`, { method: 'POST' }))
        .status,
    ).toBe(404);

    const asset = await uploadAsset(TEST_FILES.image);
    expect(
      (await fetch(`${API_BASE}/api/media/${asset.id}/subtitles/${UNKNOWN_ID}/content`)).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${API_BASE}/api/media/${asset.id}/subtitles/${UNKNOWN_ID}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(404);
  });

  test('extracting embedded subtitles from an audio asset reports no tracks', async () => {
    const asset = await uploadAsset(TEST_FILES.audio);

    const res = await fetch(`${API_BASE}/api/media/${asset.id}/subtitles/extract`, {
      method: 'POST',
    });
    // Documented contract: extraction degrades gracefully (missing ffprobe,
    // unreadable stream, no subtitle streams) and returns an empty result.
    expect(res.ok).toBeTruthy();
    const body = await res.json();
    expect(body.extracted_count).toBe(0);
    expect(body.tracks).toEqual([]);
    expect(String(body.message)).toContain('No embedded subtitle tracks found');
  });

  /* ---------------------------------------------------------------- */
  /*  Embeddings backfill                                             */
  /* ---------------------------------------------------------------- */

  test('backfill embeddings returns status and count and validates max_rows', async () => {
    const res = await fetch(`${API_BASE}/api/media/backfill-embeddings?max_rows=5`, {
      method: 'POST',
    });
    expect(res.ok).toBeTruthy();
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.backfilled).toBe('number');
    expect(body.backfilled).toBeGreaterThanOrEqual(0);
    expect(body.backfilled).toBeLessThanOrEqual(5);

    const zero = await fetch(`${API_BASE}/api/media/backfill-embeddings?max_rows=0`, {
      method: 'POST',
    });
    expect(zero.status).toBe(400);

    const tooMany = await fetch(`${API_BASE}/api/media/backfill-embeddings?max_rows=10001`, {
      method: 'POST',
    });
    expect(tooMany.status).toBe(400);
  });

  /* ---------------------------------------------------------------- */
  /*  CatalogPanel tag-filter UI                                      */
  /* ---------------------------------------------------------------- */

  test('catalog tag filter chip narrows the catalog grid', async ({ page }) => {
    const tagged = await uploadAsset(TEST_FILES.image);
    const untagged = await uploadAsset(TEST_FILES.image);
    const tagName = uniqueName('ui-filter');

    const addRes = await addTagToAsset(tagged.id, tagName);
    expect(addRes.status).toBe(201);

    await page.goto('/');
    await navigateToTab(page, 'Catalog Search');

    const taggedTitle = page.getByText(tagged.title, { exact: true });
    const untaggedTitle = page.getByText(untagged.title, { exact: true });
    await expect(taggedTitle).toBeVisible({ timeout: 15000 });
    await expect(untaggedTitle).toBeVisible({ timeout: 15000 });

    // Tag chips in the "Filter by Tags" bar are buttons labelled #<name>.
    const chip = page.locator('button').filter({ hasText: `#${tagName}` }).first();
    await expect(chip).toBeVisible({ timeout: 15000 });
    await chip.click();

    await expect(page.getByText(/Matching ALL/)).toBeVisible({ timeout: 10000 });
    await expect(taggedTitle).toBeVisible();
    await expect(untaggedTitle).not.toBeVisible();

    // Clicking the chip again clears the filter.
    await chip.click();
    await expect(page.getByText(/Matching ALL/)).not.toBeVisible();
    await expect(untaggedTitle).toBeVisible();
  });
});
