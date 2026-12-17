/**
 * Deterministic timer-leak check: records every timer created while `fn` runs
 * (setTimeout/setInterval) and, once `fn` settles, reports those that are still
 * pending AND ref'd (i.e. would keep the process alive). Unrelated timers that
 * existed beforehand (jest, pollers) are never counted, unlike a global count.
 * Fired and cleared timers are `_destroyed`; unref'd library timers (undici's
 * shared fast timer) cannot hold the process open and are ignored.
 */
export async function leakedTimers<T>(fn: () => Promise<T>, settleMs = 2000): Promise<{ value: T; leaked: number }> {
  const created: any[] = [];
  const st = global.setTimeout;
  const si = global.setInterval;
  global.setTimeout = ((...a: any[]) => {
    const t = (st as any)(...a);
    created.push(t);
    return t;
  }) as any;
  global.setInterval = ((...a: any[]) => {
    const t = (si as any)(...a);
    created.push(t);
    return t;
  }) as any;
  let value: T;
  try {
    value = await fn();
  } finally {
    global.setTimeout = st;
    global.setInterval = si;
  }
  const pending = () => created.filter((t) => t && !t._destroyed && (typeof t.hasRef !== 'function' || t.hasRef()));
  const end = Date.now() + settleMs;
  while (pending().length > 0 && Date.now() < end) await new Promise((r) => st(r, 20));
  return { value, leaked: pending().length };
}
