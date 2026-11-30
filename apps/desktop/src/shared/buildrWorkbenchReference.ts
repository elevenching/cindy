const workbenchReferencePattern = /^buildr-workbench:\/\/[a-f0-9]{32}\/[a-f0-9-]{36}(?:\?preview=[a-z0-9][a-z0-9-]{0,47})?$/;

/** Only Buildr's local workbench link is eligible for the composer reference. */
export function workbenchTaskReferenceFromHref(href: unknown): string | null {
  if (typeof href !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/development-workbench\?focus=[A-Za-z0-9%._~-]+$/.test(href)) return null;
  const url = URL.parse(href);
  const reference = url?.searchParams.get('focus');
  return reference && workbenchReferencePattern.test(reference) ? reference : null;
}

/** Full URLs carry their source. Relative paths cannot identify an installation. */
export function workbenchLinkTarget(href: unknown): { origin: string; path: string } | null {
  if (typeof href !== 'string' || href.length > 1024) return null;
  const reference = workbenchTaskReferenceFromHref(href);
  const id = /^http:\/\/127\.0\.0\.1:\d{1,5}\/development-workbench\?task=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(href)?.[1];
  if (!reference && !id) return null;
  const url = URL.parse(href);
  if (!url || !url.port) return null;
  const query = new URLSearchParams();
  if (reference) query.set('focus', reference);
  else if (id) query.set('locate', id);
  query.set('embed', 'cindy');
  return { origin: url.origin, path: '/development-workbench?' + query.toString() };
}
