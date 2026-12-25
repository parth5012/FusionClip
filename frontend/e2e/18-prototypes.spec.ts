import {
  test,
  expect,
  TEST_FILES,
  navigateToTab,
} from './fixtures';
import type { Page } from '@playwright/test';

/**
 * Suite 18 — Prototypes and production-editor gaps (round 2).
 *
 * Code-verified surface map:
 *   - `/editor-prototype` (#120) is a throwaway, CSS-only design exploration.
 *     No production navigation links to it (grep: only its own route imports
 *     EditorPrototypePanel); it calls no backend APIs and loads a picsum
 *     placeholder. Covered here for render/switch basics only, with picsum
 *     mocked so the suite never makes a real external call.
 *   - `PrototypeSwitcher` is mounted ONLY by EditorPrototypePanel. The
 *     production UpscalePanel mounts upscale/VariantA fixed — VariantB/C are
 *     never imported anywhere in src (dead prototype code), so they are
 *     inventoried as exclusions, and a test pins the production absence.
 *   - Production editor (#121) gaps not covered by 11-image-editor.spec.ts:
 *     rotate clamping, crop aspect, before/after toggle, Cancel revert,
 *     busy disabling, and load-failure error cards. These use page.route
 *     mocks for the catalog/recipe endpoints (independent, no uploads).
 */

const PNG = TEST_FILES.image.buffer;

/** Set a React controlled range input (by locator index) via native setter. */
async function setRangeByIndex(page: Page, index: number, value: number) {
  await page.locator('input[type="range"]').nth(index).evaluate((el, val) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(input, String(val));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

/** Set a React controlled range input addressed by data-testid. */
async function setRangeByTestId(page: Page, testId: string, value: number) {
  await page.getByTestId(testId).evaluate((el, val) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(input, String(val));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

/** Mock the picsum placeholder the prototype variants hot-link. */
async function mockPicsum(page: Page) {
  await page.route('https://picsum.photos/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG }),
  );
}

interface EditorMockState {
  catalog: unknown[];
  versions: unknown[];
  saveDelayMs: number;
}

function mockAsset(id: number, filePath: string, contentType: string) {
  return {
    id,
    title: filePath,
    file_path: filePath,
    file_size: 10,
    content_type: contentType,
    duration: 0,
    url: `/${filePath}`,
    source_path: null,
    source_url: null,
    upscaled_assets: [],
    tags: [],
    created_at: null,
  };
}

/** Intercept catalog + recipe endpoints; `state` is read live per request. */
async function installEditorMocks(page: Page, state: EditorMockState) {
  await page.route('**/api/media**', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(state.catalog),
    }),
  );
  await page.route('**/api/editor/recipes**', async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        source_path: url.searchParams.get('source_path') ?? '',
        versions: state.versions,
      }),
    });
  });
  await page.route('**/api/editor/recipe', async (route) => {
    if (state.saveDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.saveDelayMs));
    }
    const body = route.request().postDataJSON() as {
      source_path: string;
      recipe: Record<string, unknown>;
    };
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'SAVED',
        version: 1,
        recipe_version: 1,
        source_path: body.source_path,
        file_path: `edits/${body.source_path}`,
        url: `/edits/${body.source_path}`,
        recipe: body.recipe,
      }),
    });
  });
}

const DEFAULT_RECIPE_OBJ = {
  exposure: 0,
  brightness: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  tint: 0,
  grain: 0,
  rotate: 0,
  cropAspect: 'free',
};

test.describe('Prototypes and editor gaps', () => {
  /* ── /editor-prototype (#120 throwaway) ────────────────────────────── */

  test('prototype route renders switcher and honours ?v= initial variant', async ({ page }) => {
    await mockPicsum(page);

    await page.goto('/editor-prototype');
    await expect(
      page.getByRole('heading', { name: /Editor shell prototype/ }),
    ).toBeVisible();
    await expect(page.getByText(/PROTOTYPE #120 — throwaway/)).toBeVisible();
    const switcher = page.getByLabel('Prototype switcher');
    await expect(switcher).toBeVisible();
    await expect(switcher.getByText('UI Prototype (#95)')).toBeVisible();
    await expect(page.getByText('A: Canvas left + sliders right')).toBeVisible();

    /* Switcher buttons cycle the three layouts. Variant names appear both as
       switcher buttons and headings, so assert on headings (strict mode). */
    await switcher.getByRole('button', { name: 'B: Bottom drawer' }).click();
    await expect(page.getByText('B: Canvas center + bottom drawer')).toBeVisible();
    await switcher.getByRole('button', { name: 'C: Stepped' }).click();
    await expect(page.getByText('C: Stepped').first()).toBeVisible();
    await page.getByTitle('Next Variant (Right Arrow)').click();
    await expect(page.getByText('A: Canvas left + sliders right')).toBeVisible();

    /* ?v= deep links land on the requested variant; unknown values fall back to A */
    await page.goto('/editor-prototype?v=b');
    await expect(page.getByText('B: Canvas center + bottom drawer')).toBeVisible();
    await page.goto('/editor-prototype?v=c');
    await expect(page.getByText('C: Stepped').first()).toBeVisible();
    await page.goto('/editor-prototype?v=x');
    await expect(page.getByText('A: Canvas left + sliders right')).toBeVisible();
  });

  test('prototype switcher Arrow keys switch variants and ignore keys from inputs', async ({ page }) => {
    await mockPicsum(page);
    await page.goto('/editor-prototype');

    /* Focus the page (not an input), then ArrowRight walks A → B → C → A */
    await page.getByRole('heading', { name: /Editor shell prototype/ }).click();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('B: Canvas center + bottom drawer')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('C: Stepped').first()).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('A: Canvas left + sliders right')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByText('C: Stepped').first()).toBeVisible();

    /* Guard: with focus inside a slider input, arrows must NOT switch */
    await page.locator('input[type="range"]').first().click();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('C: Stepped').first()).toBeVisible();
    await expect(page.getByText('B: Canvas center + bottom drawer')).toHaveCount(0);
  });

  test('prototype Variant B tabs and Variant C steps render their controls', async ({ page }) => {
    await mockPicsum(page);
    await page.goto('/editor-prototype?v=b');

    /* B: light tab is default; color and grain-crop tabs swap the controls */
    await expect(page.getByText('Exposure').first()).toBeVisible();
    await page.getByRole('button', { name: 'color', exact: true }).click();
    await expect(page.getByText('Tint', { exact: true })).toBeVisible();
    await expect(page.getByText('Exposure', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'grain-crop', exact: true }).click();
    await expect(page.getByText('Grain', { exact: true })).toBeVisible();

    /* C: stepped rail — adjust (sliders), crop (rotate), export (recipe JSON) */
    await page.getByLabel('Prototype switcher').getByRole('button', { name: 'C: Stepped' }).click();
    await expect(page.getByText('Exposure').first()).toBeVisible();
    await page.locator('button:text-is("crop")').click();
    await expect(page.getByText(/rotate -?\d+°/)).toBeVisible();
    /* Sidebar step button is the first "export" button in DOM order */
    await page.getByRole('button', { name: 'export', exact: true }).first().click();
    await expect(page.getByText(/"exposure"/).first()).toBeVisible();
  });

  test('prototype Variant A slider, rotate clamp, before/after toggle and action log', async ({ page }) => {
    await mockPicsum(page);
    await page.goto('/editor-prototype');

    /* First slider (Exposure) drives the live recipe JSON */
    await setRangeByIndex(page, 0, 40);
    await expect(page.getByText(/"exposure": 40/)).toBeVisible();

    /* Rotate +5° steps clamp at the declared +45° ceiling */
    const rotatePlus = page.getByRole('button', { name: /⟳ \+5°/ });
    for (let i = 0; i < 10; i++) await rotatePlus.click();
    await expect(page.getByText(/"rotate": 45/)).toBeVisible();
    await rotatePlus.click();
    await expect(page.getByText(/"rotate": 45/)).toBeVisible();

    /* Before/after toggle drops the CSS filter (true original) */
    await page.getByRole('button', { name: /toggle$/ }).click();
    await expect(page.getByRole('button', { name: /Before \(original\) — toggle/ })).toBeVisible();
    const filterOnOriginal = await page
      .locator('img[alt="prototype source"]')
      .evaluate((el) => (el as HTMLImageElement).style.filter);
    expect(filterOnOriginal).toBe('none');

    /* Apply/Cancel/Export only append to the local log (no persistence) */
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByText(/• apply/)).toBeVisible();
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByText(/• export recipe v1/)).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByText(/cancel→reset/)).toBeVisible();
    await expect(page.getByText(/"exposure": 0/)).toBeVisible();
  });

  /* ── Production Upscale Studio (UpscalePanel mounts VariantA only) ─── */

  test('production Upscale Studio mounts Variant A only with no prototype switcher', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Upscale Studio');
    await expect(page.getByText('Magnific Generative Upscaler')).toBeVisible({ timeout: 15000 });

    /* VariantA production controls are present */
    await expect(page.getByTestId('upscale-source-select')).toBeVisible();
    await expect(page.getByTestId('upscale-mode-creative')).toBeVisible();

    /* The #95 switcher and the dead B/C prototype layouts are absent */
    await expect(page.getByLabel('Prototype switcher')).toHaveCount(0);
    await expect(page.getByText('UI Prototype (#95)')).toHaveCount(0);
    await expect(page.getByText('Magnific HUD')).toHaveCount(0);
    await expect(page.getByText('Batch Upscale Catalog')).toHaveCount(0);
  });

  test('production upscale Variant A precision mode swaps the control cluster', async ({ page }) => {
    await page.goto('/');
    await navigateToTab(page, 'Upscale Studio');
    await expect(page.getByText('Magnific Generative Upscaler')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Fidelity Preset')).toBeVisible();

    /* Precision mode replaces creative presets/sliders with SR controls */
    await page.getByTestId('upscale-mode-precision').click();
    await expect(page.getByText('Super-Resolution Engine')).toBeVisible();
    await expect(page.getByTestId('precision-sharpness')).toBeVisible();
    await expect(page.getByTestId('precision-engine-hat')).toBeVisible();
    await expect(page.getByText('Fidelity Preset')).toHaveCount(0);

    /* Back to creative restores the fidelity cluster */
    await page.getByTestId('upscale-mode-creative').click();
    await expect(page.getByText('Fidelity Preset')).toBeVisible();
    await expect(page.getByTestId('precision-sharpness')).toHaveCount(0);
  });

  /* ── Production editor (#121) gaps — mocked catalog/recipes ────────── */

  test('production editor rotate clamp, crop aspect and initial undo/redo disabled state', async ({ page }) => {
    const state: EditorMockState = {
      catalog: [mockAsset(4242, 'proto-gap.png', 'image/png')],
      versions: [],
      saveDelayMs: 0,
    };
    await installEditorMocks(page, state);
    await page.goto('/editor/4242');
    await expect(page.getByTestId('adjust-panel')).toBeVisible({ timeout: 15000 });

    /* Fresh load: history is empty, so undo/redo start disabled */
    await expect(page.getByTestId('adjust-undo')).toBeDisabled();
    await expect(page.getByTestId('adjust-redo')).toBeDisabled();

    /* Rotate +5° steps clamp at +45° (extra clicks are no-ops) */
    for (let i = 0; i < 10; i++) await page.getByTestId('adjust-rotate-plus').click();
    await expect(page.getByTestId('adjust-rotate-value')).toHaveText('45°');
    await page.getByTestId('adjust-rotate-plus').click();
    await expect(page.getByTestId('adjust-rotate-value')).toHaveText('45°');
    await expect(page.getByTestId('editor-recipe-json')).toContainText('"rotate":45');

    /* …and at −45° on the way down */
    for (let i = 0; i < 19; i++) await page.getByTestId('adjust-rotate-minus').click();
    await expect(page.getByTestId('adjust-rotate-value')).toHaveText('-45°');

    /* Crop aspect select writes into the canonical recipe JSON */
    await page.getByTestId('adjust-crop').selectOption('16:9');
    await expect(page.getByTestId('editor-recipe-json')).toContainText('"cropAspect":"16:9"');
  });

  test('production editor before/after toggle shows original filter and rotation', async ({ page }) => {
    const state: EditorMockState = {
      catalog: [mockAsset(4243, 'proto-toggle.png', 'image/png')],
      versions: [],
      saveDelayMs: 0,
    };
    await installEditorMocks(page, state);
    await page.goto('/editor/4243');
    await expect(page.getByTestId('editor-preview')).toBeVisible({ timeout: 15000 });

    await setRangeByTestId(page, 'adjust-slider-exposure', 50);
    await page.getByTestId('adjust-rotate-plus').click();

    const styleOf = () =>
      page.getByTestId('editor-preview').evaluate((el) => {
        const img = el as HTMLImageElement;
        return { filter: img.style.filter, transform: img.style.transform };
      });
    const filtered = await styleOf();
    expect(filtered.filter).not.toBe('none');
    expect(filtered.transform).toBe('rotate(5deg)');

    /* Toggle to Before: true original — no filter, no rotation */
    await page.getByTestId('editor-toggle-before-after').click();
    await expect(page.getByTestId('editor-toggle-before-after')).toHaveText(
      'Before (original) — toggle',
    );
    const original = await styleOf();
    expect(original.filter).toBe('none');
    expect(original.transform).toBe('rotate(0deg)');

    /* Toggle back restores the filtered preview */
    await page.getByTestId('editor-toggle-before-after').click();
    const back = await styleOf();
    expect(back.filter).not.toBe('none');
    expect(back.transform).toBe('rotate(5deg)');
  });

  test('production editor Cancel reverts to defaults then to saved version', async ({ page }) => {
    const state: EditorMockState = {
      catalog: [mockAsset(4244, 'proto-cancel.png', 'image/png')],
      versions: [],
      saveDelayMs: 0,
    };
    await installEditorMocks(page, state);
    await page.goto('/editor/4244');
    await expect(page.getByTestId('adjust-panel')).toBeVisible({ timeout: 15000 });

    /* No saved version: Cancel reverts edits to the default recipe */
    await setRangeByTestId(page, 'adjust-slider-exposure', 40);
    await setRangeByTestId(page, 'adjust-slider-grain', 20);
    await page.getByTestId('editor-cancel').click();
    await expect(page.getByTestId('adjust-slider-exposure')).toHaveValue('0');
    await expect(page.getByTestId('adjust-slider-grain')).toHaveValue('0');
    await expect(page.getByTestId('editor-status')).toContainText(
      'Reverted to defaults (nothing saved yet).',
    );

    /* With a saved version: reload replays it, Cancel reverts to it */
    state.versions = [
      {
        version: 3,
        file_path: 'edits/proto-cancel.png',
        recipe: { ...DEFAULT_RECIPE_OBJ, exposure: 10 },
      },
    ];
    await page.reload();
    await expect(page.getByTestId('adjust-slider-exposure')).toHaveValue('10', { timeout: 10000 });
    await setRangeByTestId(page, 'adjust-slider-exposure', 80);
    await page.getByTestId('editor-cancel').click();
    await expect(page.getByTestId('adjust-slider-exposure')).toHaveValue('10');
    await expect(page.getByTestId('editor-status')).toContainText('Reverted to saved version 3.');
  });

  test('production editor busy state disables controls during Apply', async ({ page }) => {
    const state: EditorMockState = {
      catalog: [mockAsset(4245, 'proto-busy.png', 'image/png')],
      versions: [],
      saveDelayMs: 2000,
    };
    await installEditorMocks(page, state);
    await page.goto('/editor/4245');
    await expect(page.getByTestId('adjust-panel')).toBeVisible({ timeout: 15000 });

    await setRangeByTestId(page, 'adjust-slider-exposure', 5);
    await page.getByTestId('editor-apply').click();

    /* While the (mock-delayed) save is in flight every control is disabled */
    await expect(page.getByTestId('editor-apply')).toBeDisabled();
    await expect(page.getByTestId('adjust-slider-exposure')).toBeDisabled();
    await expect(page.getByTestId('editor-cancel')).toBeDisabled();
    await expect(page.getByTestId('adjust-undo')).toBeDisabled();

    /* …and they re-enable once the save lands */
    await expect(page.getByTestId('editor-saved-version')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('editor-apply')).toBeEnabled();
    await expect(page.getByTestId('adjust-slider-exposure')).toBeEnabled();
  });

  test('production editor load failures show error card for missing and non-image assets', async ({ page }) => {
    const state: EditorMockState = {
      catalog: [mockAsset(4242, 'proto-gap.png', 'image/png')],
      versions: [],
      saveDelayMs: 0,
    };
    await installEditorMocks(page, state);

    /* Unknown id: catalog lookup misses */
    await page.goto('/editor/999999');
    await expect(page.getByTestId('editor-error')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('editor-error')).toContainText('was not found in the catalog');

    /* Known but non-image asset: editor is images-only in v1 */
    state.catalog = [mockAsset(7777, 'proto-clip.mp4', 'video/mp4')];
    await page.goto('/editor/7777');
    await expect(page.getByTestId('editor-error')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('editor-error')).toContainText('is not an image');
    await expect(page.getByTestId('adjust-panel')).toHaveCount(0);
  });
});
