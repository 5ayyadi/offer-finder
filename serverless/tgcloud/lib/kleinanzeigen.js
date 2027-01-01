// The one network path to Kleinanzeigen. Every request is charged to the
// invocation's budget; bad answers in a row mean we're being blocked and stop the
// run (the admins are alerted by the scheduler). There's no sleeping in the
// isolate, so pacing comes from small per-slice request budgets.
import { fetch } from 'sdk';
import { CONFIG } from './config.js';
import { getState } from './store.js';

export const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
};

const CHALLENGE_MARKERS = ['captcha', 'kein roboter', 'bot detection', 'access denied'];
const MIN_PLAUSIBLE_BODY_LENGTH = 1000;

/** 'ok' | 'gone' (deleted ad) | 'throttled' | 'blocked' | 'suspicious' */
export function classifyResponse(status, html) {
  if (status === 404 || status === 410) return 'gone';
  if (status === 429) return 'throttled';
  const lowered = html.toLowerCase();
  if (CHALLENGE_MARKERS.some((marker) => lowered.includes(marker))) return 'blocked';
  if (status >= 400 || html.length < MIN_PLAUSIBLE_BODY_LENGTH) return 'suspicious';
  return 'ok';
}

/** The slice has to end now. reason: 'kill-switch' | 'requests' | 'time' | 'blocked' | 'llm-budget' | 'llm-unavailable' | 'network' */
export class StopSlice extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = reason;
  }
}

/** This one page didn't work. transient: try again later (network); otherwise give up on it. */
export class PageFailed extends Error {
  constructor(outcome, transient, message = outcome) {
    super(message);
    Object.assign(this, { outcome, transient });
  }
}

export async function killSwitchOn() {
  return CONFIG.killSwitch || (await getState('kill_switch')) === 'on';
}

export async function fetchPage(url, budget) {
  if (budget.requests <= 0) throw new StopSlice('requests');
  if (budget.timeLeft() < CONFIG.run.minRequestMs) throw new StopSlice('time');
  budget.requests--;
  let status;
  let html;
  try {
    const res = await fetch(url, { headers: HEADERS });
    status = res.status;
    html = await res.text();
  } catch (error) {
    countFailure(budget, 'network');
    throw new PageFailed('network', true, error.message);
  }
  const outcome = classifyResponse(status, html);
  if (outcome === 'ok') {
    budget.failures = 0;
    return html;
  }
  if (outcome === 'gone') throw new PageFailed('gone', false, `HTTP ${status}`);
  countFailure(budget, outcome);
  // throttled/blocked says nothing about the listing: try it again later
  throw new PageFailed(outcome, outcome === 'throttled' || outcome === 'blocked', `HTTP ${status}, ${outcome}`);
}

function countFailure(budget, outcome) {
  budget.failures++;
  if (budget.failures >= CONFIG.run.maxConsecutiveFailures) {
    throw new StopSlice('blocked', `Kleinanzeigen is blocking requests (${budget.failures} bad answers in a row, last: ${outcome})`);
  }
}
