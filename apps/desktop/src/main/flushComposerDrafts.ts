import { BrowserWindow, MessageChannelMain } from 'electron';

import { FLUSH_COMPOSER_DRAFTS } from '../shared/composerDraftFlush';
import { isTrustedAppRendererWindow } from './security/trustedAppRenderer';

const ACK_TIMEOUT_MS = 250;

export async function flushOpenComposerDrafts(): Promise<void> {
  const windows = BrowserWindow.getAllWindows().filter(isTrustedAppRendererWindow);
  await Promise.all(windows.map(window => new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannelMain();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      port1.close();
      resolve();
    };
    const timer = setTimeout(done, ACK_TIMEOUT_MS);
    port1.once('message', done);
    port1.once('close', done);
    port1.start();
    try {
      window.webContents.postMessage(FLUSH_COMPOSER_DRAFTS, null, [port2]);
    } catch {
      port2.close();
      done();
    }
  })));
}
