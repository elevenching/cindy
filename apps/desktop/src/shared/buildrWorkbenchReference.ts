const workbenchReferencePattern = /^buildr-workbench:\/\/[a-f0-9]{32}\/[a-f0-9-]{36}(?:\?preview=[a-z0-9][a-z0-9-]{0,47})?$/;

/** Only Buildr's local workbench link is eligible for the composer reference. */
export function workbenchTaskReferenceFromHref(href: unknown): string | null {
  if (typeof href !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/development-workbench\?focus=[A-Za-z0-9%._~-]+$/.test(href)) return null;
  const url = URL.parse(href);
  const reference = url?.searchParams.get('focus');
  return reference && workbenchReferencePattern.test(reference) ? reference : null;
}
