import assert from 'node:assert/strict';

export default {
  name: 'sticky-turn-header',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 640 },
  real: 'MessageStream, StickyTurnHeader, SessionComposerRegion, TurnStatusRow, TurnClockContext, useStickyTurnHeaderVisibility, UserMessage, WorkGroupBlock, TopRightChipStack and theme CSS layers',
  notCovered:
    'Live model streaming over IPC/device-link, main-process SQLite clock drift adjustments, and wallpaper blur transitions; host session clock reads use deterministic fixture values',
  stubs: {
    'src/renderer/components/chat/GhostToolCard':
      'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
  },
  cases: {
    default: {
      about: 'Active running turn scrolled past the prompt pins user bubble and live HH:MM:SS status row at top',
    },
    'translucent-content': {
      about: 'Fixed regions share the translucent task background while the viewport clips scrolled messages',
    },
    wallpaper: {
      about: 'The wallpaper spans the fixed header, scrolling messages and composer',
    },
    'long-prompt': {
      about: 'Long active user instruction collapses to two lines in the sticky header and toggles expand/collapse',
    },
    'completed-multi': {
      about: 'Completed multi-turn conversation preserves per-turn executor, model, and total elapsed HH:MM:SS inline',
    },
    narrow: {
      about: '360px split pane keeps sticky turn header aligned without overflow or floating chip collision',
      viewport: { width: 360, height: 640 },
    },
    'companion-wallpaper': {
      about: 'Companion bubbles stop above the borderless composer and share the window wallpaper',
    },
    'companion-blurred-wallpaper': {
      about: 'Blurred wallpaper stays continuous behind companion messages and the composer',
    },
    'companion-narrow': {
      about: 'Narrow companion chat keeps the latest message visible as its composer grows',
      viewport: { width: 360, height: 640 },
    },
  },
  async ready(page) {
    await page.locator('[data-scroll-container]').waitFor();
  },
  async check(page, ui) {
    const scrollContainer = page.locator('[data-scroll-container]');
    const composer = page.locator('[data-session-composer-region]');
    const checkComposerBoundary = async () => {
      const viewport = await scrollContainer.boundingBox();
      const footer = await composer.boundingBox();
      assert.ok(viewport && footer && Math.abs(viewport.y + viewport.height - footer.y) < 1,
        'scrolling messages must end above the composer');
    };
    await checkComposerBoundary();
    assert.equal(await composer.evaluate((el) => getComputedStyle(el).borderTopWidth),
      '0px', 'the composer must meet the viewport without a divider');

    // The pre-fix companion overlay occupied part of the scroll viewport.
    // Render a narrow companion with real MessageStream bubbles and grow the
    // composer to check that following the latest reply still works.
    if (ui.case.startsWith('companion')) {
      const waitForTail = () => page.waitForFunction(() => {
        const viewport = document.querySelector('[data-scroll-container]');
        return viewport && viewport.scrollHeight > viewport.clientHeight &&
          viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 1;
      });
      await waitForTail();
      const before = await scrollContainer.boundingBox();
      await page.getByRole('button', { name: 'Toggle input height' }).click();
      await checkComposerBoundary();
      const after = await scrollContainer.boundingBox();
      assert.ok(before && after && after.height < before.height, 'the viewport must shrink as the composer grows');
      await waitForTail();
      for (const region of [scrollContainer, composer]) {
        assert.equal(await region.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      }
      if (ui.case.endsWith('wallpaper')) {
        await page.locator('html[data-wallpaper-active="true"]').waitFor({ state: 'attached' });
      }
      if (ui.case === 'companion-blurred-wallpaper') {
        await page.locator('html[data-wallpaper-blur="true"]').waitFor({ state: 'attached' });
      }
      await ui.capture('companion-expanded-composer');
      return;
    }
    await page.locator('[data-turn-status-row]').first().waitFor();
    if (ui.case === 'completed-multi') {
      const rows = page.locator('[data-turn-status-row]');
      assert.equal(await rows.count(), 2);
      assert.equal(await page.locator('[data-sticky-turn-header]').count(), 0);
      const firstText = (await rows.nth(0).textContent()) ?? '';
      const secondText = (await rows.nth(1).textContent()) ?? '';
      assert.ok(firstText.includes('Claude Code') && firstText.includes('00:01:35'));
      assert.ok(secondText.includes('Antigravity') && secondText.includes('00:02:08'));
      return;
    }

    if (ui.case === 'translucent-content') {
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--content-area', 'var(--surface-hsl) / 0.5');
      });
    }
    if (ui.case === 'wallpaper') {
      await page.locator('html[data-wallpaper-active="true"]').waitFor({ state: 'attached' });
    }

    // Scroll down past the active user message so StickyTurnHeader engages.
    const scrolled = await scrollContainer.evaluate((el) => {
      const targetTop = Math.min(360, Math.max(0, el.scrollHeight - el.clientHeight));
      el.scrollTop = targetTop;
      el.dispatchEvent(new Event('scroll'));
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
    });
    assert.ok(scrolled.scrollHeight > scrolled.clientHeight && scrolled.scrollTop > 120);

    const sticky = page.locator('[data-sticky-turn-header]');
    await sticky.waitFor({ state: 'visible' });
    assert.equal(await sticky.evaluate((el) => getComputedStyle(el).borderBottomWidth),
      '0px', 'the sticky header must meet the viewport without a divider');
    // Electron UI regression for 332d3b52e0: pinning one running turn exposed
    // two different fills. The boundary checks alone miss that color break.
    const transparent = 'rgba(0, 0, 0, 0)';
    const taskBackground = await page.locator('[data-ui-page-subject]').evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    );
    if (ui.case === 'wallpaper') {
      assert.equal(taskBackground, transparent, 'the task must show the window wallpaper');
    } else {
      assert.notEqual(taskBackground, transparent, 'the task must paint its content background');
    }
    for (const region of [sticky, scrollContainer, composer]) {
      assert.equal(await region.evaluate((el) => getComputedStyle(el).backgroundColor),
        transparent, 'each region must show the shared task background');
    }
    assert.equal(await scrollContainer.evaluate((el) => getComputedStyle(el).overflowY), 'auto',
      'the message viewport must clip its own scrolling content');
    const box = await sticky.boundingBox();
    const viewport = await scrollContainer.boundingBox();
    assert.ok(box && viewport && Math.abs(box.y + box.height - viewport.y) < 1 && box.height > 40,
      'the message viewport must start below the pinned header');
    await checkComposerBoundary();

    const stickyText = (await sticky.textContent()) ?? '';
    assert.ok(stickyText.includes('Antigravity'));
    assert.ok(stickyText.includes('Google AI / Orchestrator (Neon)'));
    assert.ok(stickyText.includes('03:15:28'));

    if (ui.case === 'long-prompt') {
      const toggle = sticky.locator('[data-sticky-turn-toggle]');
      await toggle.waitFor({ state: 'visible' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await ui.capture('collapsed');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await checkComposerBoundary();
      await ui.capture('expanded');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      return;
    }

    // Verify PrevMessageJumpChip does not duplicate or overlap the pinned active user turn.
    assert.equal(await page.locator('[data-top-right-chip-stack] button').count(), 0);

    await ui.capture('sticky-scrolled');
  },
};
