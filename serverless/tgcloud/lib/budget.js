// What one invocation may still spend: wall time (a run is cut off at 30 s),
// Kleinanzeigen requests and LLM calls. Date.now() advances across I/O here,
// which is where the time goes.
export function createBudget({ ms, requests, llmCalls, now = () => Date.now() }) {
  const deadline = now() + ms;
  return {
    requests,
    llmCalls,
    failures: 0, // bad Kleinanzeigen answers in a row
    timeLeft: () => deadline - now(),
  };
}
