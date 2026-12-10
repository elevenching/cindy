import { useEffect, useState } from 'react';

const EMPTY: ReadonlySet<string> = new Set();

export function useAttachedSessionIds(): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(EMPTY);

  useEffect(() => {
    const binding = window.electronAPI?.binding;
    if (!binding?.listAttached) return;
    let cancelled = false;
    let revision = 0;

    const refresh = async () => {
      const request = ++revision;
      try {
        const r = await binding.listAttached();
        if (cancelled || request !== revision) return;
        setIds(new Set(r.sessionIds));
      } catch {
        if (cancelled || request !== revision) return;
        setIds(EMPTY);
      }
    };

    const unsubscribe = binding.onChanged?.((payload) => {
      if (payload && 'unavailable' in payload) {
        revision++;
        setIds(EMPTY);
        return;
      }
      void refresh();
    });
    void refresh();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  return ids;
}
