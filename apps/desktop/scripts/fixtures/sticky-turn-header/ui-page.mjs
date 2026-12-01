import assert from 'node:assert/strict';

async function sampleTurn(page, userId, top) {
  return page.evaluate(async ({ userId, top }) => {
    const viewport = document.querySelector('[data-scroll-container]');
    if (top !== undefined) viewport.scrollTop = top;
    for (let frame = 0; frame < 3; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const presented = document.querySelector('[data-sticky-turn-header], [data-sticky-turn-travel]');
    const docked = presented?.hasAttribute('data-sticky-turn-header') ?? false;
    const inlineStatus = viewport.querySelector(`[data-turn-status-row="${userId}"][data-turn-status-variant="inline"]`);
    const stickyStatus = presented?.querySelector(`[data-turn-status-row="${userId}"]`);
    const inlineUser = viewport.querySelector(`[data-user-msg-id="${userId}"]`);
    const inlineBubble = inlineUser?.querySelector('[data-user-message-bubble]');
    const shownBubble = stickyStatus
      ? presented.querySelector('[data-sticky-turn-prompt]')
      : inlineBubble;
    const shownBubbleBounds = shownBubble?.getBoundingClientRect();
    const stickyText = stickyStatus && presented.querySelector('[data-sticky-turn-text]');
    const stickyTextBounds = stickyText?.getBoundingClientRect();
    const stickyTextStyle = stickyText && getComputedStyle(stickyText);
    const viewportBox = viewport.getBoundingClientRect();
    const visibleHeight = (element) => {
      if (!element?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 0;
      const bounds = element.getBoundingClientRect();
      const top = viewport.contains(element) ? viewportBox.top : 0;
      return Math.max(0, Math.min(bounds.bottom, viewportBox.bottom) - Math.max(bounds.top, top));
    };
    const inlineStatusHeight = visibleHeight(inlineStatus);
    const stickyStatusHeight = visibleHeight(stickyStatus);
    return {
      scrollTop: viewport.scrollTop,
      viewportTop: viewportBox.top,
      viewportHeight: viewportBox.height,
      inlineUserTop: inlineUser?.getBoundingClientRect().top,
      inlineBubbleTop: inlineBubble?.getBoundingClientRect().top,
      inlineStatusBottom: inlineStatus?.getBoundingClientRect().bottom,
      dockedStatusBottom: docked ? stickyStatus?.getBoundingClientRect().bottom : undefined,
      shownBubble: shownBubbleBounds ? {
        top: shownBubbleBounds.top,
        left: shownBubbleBounds.left,
        width: shownBubbleBounds.width,
      } : null,
      stickyText: stickyTextBounds ? {
        top: stickyTextBounds.top,
        left: stickyTextBounds.left,
        width: stickyTextBounds.width,
        lineClamp: Number(stickyTextStyle.webkitLineClamp),
        visibleLines: visibleHeight(stickyText) / parseFloat(stickyTextStyle.lineHeight),
      } : null,
      bodyTop: inlineStatus?.nextElementSibling?.getBoundingClientRect().top,
      promptCopies: Number(visibleHeight(inlineUser?.querySelector('[data-selection-quote-body]')) > 0)
        + Number(visibleHeight(stickyText) > 0),
      toggleCopies: [
        ...(inlineUser?.querySelectorAll('button[aria-expanded]') ?? []),
        presented?.querySelector('[data-sticky-turn-toggle]'),
      ].filter((button) => visibleHeight(button) > 0 && !button.closest('[inert]')).length,
      statusCopies: Number(inlineStatusHeight > 0) + Number(stickyStatusHeight > 0),
      statusBottom: (stickyStatusHeight > 0 ? stickyStatus : inlineStatus)?.getBoundingClientRect().bottom,
      statusFullyVisible: stickyStatusHeight > 0
        ? stickyStatusHeight === stickyStatus.getBoundingClientRect().height
        : inlineStatusHeight > 0 && inlineStatusHeight === inlineStatus.getBoundingClientRect().height,
    };
  }, { userId, top });
}

/**
 * Production MessageStream, isolated UI integration. The old first-prompt-top
 * trigger showed two headers and moved the scroll viewport on a long prompt.
 * Checking only a deep scroll misses both failures, so sweep the status/response
 * boundary in both directions, with DOM geometry and screenshots at the switch.
 */
async function checkHandoff(page, ui, userId) {
  const atStart = await sampleTurn(page, userId);
  assert.ok(atStart.inlineStatusBottom !== undefined && atStart.inlineUserTop !== undefined);
  const userScrollTop = Math.max(0, Math.floor(atStart.scrollTop + atStart.inlineUserTop - atStart.viewportTop));
  const statusScrollBottom = atStart.scrollTop + atStart.inlineStatusBottom;
  const natural = await sampleTurn(page, userId, Math.max(0, userScrollTop - 16));
  const deep = await sampleTurn(page, userId, Math.ceil(statusScrollBottom + 32));
  assert.ok(deep.dockedStatusBottom !== undefined, 'the running turn must pin after the boundary');
  const boundary = Math.ceil(statusScrollBottom - deep.dockedStatusBottom);
  const travelStart = Math.max(0, Math.ceil(
    atStart.scrollTop + (atStart.inlineBubbleTop ?? atStart.inlineUserTop) - (deep.shownBubble?.top ?? 10),
  ));
  const travelStartSamples = Array.from({ length: 9 }, (_, index) => Math.max(0, travelStart - 4 + index));
  const nearby = Array.from({ length: 15 }, (_, index) => boundary - 7 + index);
  const approach = [...new Set([natural.scrollTop, Math.max(0, userScrollTop - 8),
    userScrollTop, userScrollTop + 6, ...travelStartSamples, ...nearby])]
    .sort((first, second) => first - second);
  const samples = [];
  for (const scrollTop of [...approach, ...approach.toReversed()]) {
    samples.push(await sampleTurn(page, userId, scrollTop));
  }
  for (const [name, top] of [
    ['before', boundary - 6], ['at', boundary], ['after', boundary + 6],
  ]) {
    await sampleTurn(page, userId, top);
    await ui.capture(`${userId}-${name}-handoff`);
  }
  const duplicate = samples.find((frame) =>
    frame.promptCopies > 1 || frame.statusCopies > 1 || frame.toggleCopies > 1);
  if (duplicate) {
    await sampleTurn(page, userId, duplicate.scrollTop);
    await ui.capture(`${userId}-duplicate`);
  }
  assert.equal(duplicate, undefined, `visible copies must be unique: ${JSON.stringify(duplicate)}`);

  for (const frame of samples) {
    assert.equal(frame.promptCopies, 1, `missing prompt at scroll ${frame.scrollTop}`);
    assert.equal(frame.statusCopies, 1, `missing model/timer at scroll ${frame.scrollTop}`);
    assert.ok(frame.statusFullyVisible, `clipped model/timer at scroll ${frame.scrollTop}`);
    assert.ok(Math.abs(frame.viewportTop - natural.viewportTop) < 1
      && Math.abs(frame.viewportHeight - natural.viewportHeight) < 1, 'pinning must keep the viewport in place');
    assert.ok(Math.abs(frame.bodyTop + frame.scrollTop - (natural.bodyTop + natural.scrollTop)) < 2,
      `assistant content jumped at scroll ${frame.scrollTop}`);
  }
  const pin = samples.findIndex((frame) => frame.dockedStatusBottom !== undefined);
  assert.ok(pin > 0 && Math.abs(samples[pin].scrollTop - boundary) <= 2,
    'the pinned status must take over at the inline status lower edge');
  assert.ok(Math.abs(samples[pin].statusBottom - samples[pin - 1].statusBottom) <= 2,
    'status position must stay continuous when it docks');
  const undock = samples.findIndex((frame, index) => index > pin && frame.dockedStatusBottom === undefined);
  assert.ok(undock > pin && Math.abs(samples[undock].statusBottom - samples[undock - 1].statusBottom) <= 2,
    'status position must stay continuous when it returns to the message stream');
  const crossing = samples.filter((frame) => Math.abs(frame.scrollTop - boundary) <= 6);
  for (const frame of crossing) {
    const text = frame.stickyText;
    assert.ok(text && deep.stickyText, 'one prompt summary must span the dock and undock positions');
    assert.ok(Math.abs(text.top - deep.stickyText.top) < 2
      && Math.abs(text.left - deep.stickyText.left) < 2
      && Math.abs(text.width - deep.stickyText.width) < 2,
      `summary position or width jumped at scroll ${frame.scrollTop}`);
  }
  const firstTravel = samples.findIndex((frame) => frame.stickyText && frame.dockedStatusBottom === undefined);
  const lastTravel = samples.findLastIndex((frame) => frame.stickyText && frame.dockedStatusBottom === undefined);
  assert.ok(firstTravel > 0 && lastTravel >= firstTravel && lastTravel < samples.length - 1,
    'the prompt must have a traveling phase before and after docking');
  for (const [from, to] of [[samples[firstTravel - 1], samples[firstTravel]],
    [samples[lastTravel], samples[lastTravel + 1]]]) {
    assert.ok(from.shownBubble && to.shownBubble);
    const scrollDelta = Math.abs(from.scrollTop - to.scrollTop);
    assert.ok(Math.abs(from.shownBubble.top - to.shownBubble.top) <= scrollDelta + 1
      && Math.abs(from.shownBubble.left - to.shownBubble.left) < 2
      && Math.abs(from.shownBubble.width - to.shownBubble.width) < 2
      && Math.abs(from.statusBottom - to.statusBottom) <= scrollDelta + 1,
      `bubble or status jumped when changing from natural to traveling at scroll ${to.scrollTop}`);
  }
  assert.ok(Math.abs(samples[firstTravel].scrollTop - travelStart) <= 2);
  const presentedFrames = samples.filter((frame) => frame.stickyText);
  for (const { stickyText: text, scrollTop } of presentedFrames) {
    assert.ok(text.lineClamp >= 2 && text.visibleLines >= text.lineClamp - 0.05,
      `partial text at scroll ${scrollTop}: ${text.visibleLines} visibly fitted vs ${text.lineClamp} lines`);
  }
  if (userId === 'u-active') {
    await sampleTurn(page, userId, samples[firstTravel].scrollTop);
    const toggle = page.locator(
      ':is([data-sticky-turn-travel], [data-sticky-turn-header]) [data-sticky-turn-toggle]',
    );
    await toggle.click();
    const expanded = await sampleTurn(page, userId);
    assert.equal(expanded.promptCopies, 1, 'expanding an approaching prompt must preserve its presentation');
    assert.equal(expanded.toggleCopies, 1, 'approaching prompt must retain its collapse control');
    assert.equal(await toggle.getAttribute('aria-expanded', { timeout: 1000 }), 'true');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded', { timeout: 1000 }), 'false');
  }
  return sampleTurn(page, userId, Math.ceil(statusScrollBottom + 32));
}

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
      about: 'Slow-scan one long prompt and timer across the sticky handoff, then stream updates and switch turns',
    },
    'long-prompt-narrow': {
      about: 'Long-prompt handoff and a turn switch remain continuous in a narrow split pane',
      viewport: { width: 360, height: 640 },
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

    const longPrompt = ui.case === 'long-prompt' || ui.case === 'long-prompt-narrow';
    if (longPrompt) {
      await sampleTurn(page, 'u-active', 0);
      await checkHandoff(page, ui, 'u-active');
    }

    const scrolled = await scrollContainer.evaluate((el, alreadyScrolled) => {
      if (!alreadyScrolled) el.scrollTop = Math.min(360, el.scrollHeight - el.clientHeight);
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
    }, longPrompt);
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
    assert.ok(box && viewport && Math.abs(box.y - viewport.y) < 1 && box.height > 40,
      'the pinned header must share the scroll origin without changing the viewport');
    await checkComposerBoundary();

    const stickyText = (await sticky.textContent()) ?? '';
    assert.ok(stickyText.includes('Antigravity'));
    assert.ok(stickyText.includes('Google AI / Orchestrator (Neon)'));
    assert.match(stickyText, /03:15:(?:2[89]|[3-5][0-9])/);

    if (longPrompt) {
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

      const activeTimer = sticky.locator('[data-turn-status-row="u-active"] [data-turn-elapsed]');
      const beforeTimer = await activeTimer.textContent();
      const beforeUpdate = await sampleTurn(page, 'u-active');
      await page.getByRole('button', { name: 'Simulate streaming output' }).click();
      await page.getByText('New simulated output received.').waitFor({ state: 'attached' });
      await page.waitForFunction((previous) =>
        document.querySelector('[data-sticky-turn-header] [data-turn-elapsed]')?.textContent !== previous,
      beforeTimer);
      const afterUpdate = await sampleTurn(page, 'u-active');
      assert.equal(afterUpdate.statusCopies, 1);
      assert.equal(afterUpdate.promptCopies, 1);
      assert.ok(Math.abs(afterUpdate.scrollTop - beforeUpdate.scrollTop) <= 1,
        'live text and tool output must not move a manually scrolled viewport');

      await page.getByRole('button', { name: 'Simulate next turn' }).click();
      await sticky.locator('[data-turn-status-row="u-active"]').waitFor({ state: 'detached' });
      // A reader following the first turn stays at their earlier scroll position
      // when the next turn appears. Approach the new turn's own boundary.
      await scrollContainer.evaluate((viewport) => {
        const user = viewport.querySelector('[data-user-msg-id="next-u-active"]');
        if (!user) throw new Error('follow-up prompt is missing from the transcript');
        viewport.scrollTop += user.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 8;
      });
      await page.locator('[data-turn-status-row="next-u-active"][data-turn-status-variant="inline"]')
        .waitFor({ state: 'attached' });
      await checkHandoff(page, ui, 'next-u-active');
      const followUp = sticky.locator('[data-turn-status-row="next-u-active"]');
      await followUp.waitFor({ state: 'attached' });
      assert.ok((await followUp.textContent())?.includes('Claude Code'));
      assert.equal(await sticky.locator('[data-sticky-turn-toggle]').getAttribute('aria-expanded'), 'false');
      return;
    }

    // Verify PrevMessageJumpChip does not duplicate or overlap the pinned active user turn.
    assert.equal(await page.locator('[data-top-right-chip-stack] button').count(), 0);

    await ui.capture('sticky-scrolled');
  },
};
