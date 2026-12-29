import { createContext, DependencyList, useCallback, useContext, useEffect, useRef, useState } from 'react';

/** '/app' for the real dashboard, '/demo' for the sample one. Links inside the dashboard start with it. */
export const BaseContext = createContext('/app');
export const useBase = () => useContext(BaseContext);

/**
 * Loads now, then again every `ms` while the tab is visible. A response that arrives after the
 * inputs changed is dropped, and a failed refresh keeps the last good data on screen.
 */
export function usePoll<T>(load: () => Promise<T> | null, ms: number, deps: DependencyList) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const latest = useCallback(load, deps);

  const reload = useCallback(async () => {
    const mine = ++run.current;
    try {
      const p = latest();
      if (!p) return;
      const next = await p;
      if (mine !== run.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (mine === run.current) setError(err instanceof Error ? err.message : 'Could not load this.');
    }
  }, [latest]);

  useEffect(() => {
    setData(null);
    setError(null);
    reload();
    const timer = setInterval(() => { if (!document.hidden) reload(); }, ms);
    return () => {
      clearInterval(timer);
      run.current += 1;
    };
  }, [reload, ms]);

  return { data, error, reload };
}
