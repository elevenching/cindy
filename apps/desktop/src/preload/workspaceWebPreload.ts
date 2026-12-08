import { ipcRenderer } from 'electron';
import { WORKSPACE_WEB_OPEN_LINK, parseWorkspaceWebLink } from '../shared/ghostWorkspaceWeb';

document.addEventListener('click', (event) => {
  if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
  const link = event.composedPath().find((target): target is HTMLAnchorElement =>
    target instanceof HTMLAnchorElement &&
    target.hasAttribute('href') &&
    target.target.toLowerCase() === '_blank' &&
    !target.hasAttribute('download'),
  );
  if (!link) return;
  const url = parseWorkspaceWebLink(link.href);
  if (!url) return;
  event.preventDefault();
  ipcRenderer.send(WORKSPACE_WEB_OPEN_LINK, url);
}, true);
