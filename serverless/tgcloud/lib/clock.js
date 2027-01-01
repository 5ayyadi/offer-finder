// The one source of "now" (unix seconds), replaceable in tests. In the isolate
// Date.now() only advances across I/O, which is all the app needs.
export const clock = {
  now: () => Math.floor(Date.now() / 1000),
  /** Milliseconds for durations: performance.now() where there is one (not on the platform, gate_timer), else Date.now(). */
  ms: () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
};

/** 'YYYY-MM-DD' in Germany: listing dates and daily caps follow German days. */
export const dayInGermany = (unixSeconds) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(unixSeconds * 1000));
