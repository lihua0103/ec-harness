/** Refresh orchestration for the workbench: pure scheduling logic, no DOM and no network.
 *  Concurrency is merged to one fetch in flight plus one queued slot, so a refresh asked for
 *  while busy is never lost. Every request carries a monotonic seq; only the newest dispatched
 *  seq may apply, a late older response is reported as stale instead of overwriting newer
 *  state. Fetcher rejections reach onError and are never swallowed. */
export function createRefreshScheduler({ fetcher, onApply, onStale, onError }) {
  let lastSeq = 0;
  let inFlight = false;
  let queued = false;
  let queuedSeq = 0;
  function applyResult(seq, payload) {
    if (seq !== lastSeq) { onStale({ seq }); return; }
    onApply({ seq, payload });
  }
  async function run(seq) {
    inFlight = true;
    try {
      applyResult(seq, await fetcher());
    } catch (error) {
      onError({ seq, error });
    } finally {
      inFlight = false;
      if (queued) { queued = false; void run(queuedSeq); }
    }
  }
  function request() {
    const seq = ++lastSeq;
    if (inFlight) { queued = true; queuedSeq = seq; } else void run(seq);
    return seq;
  }
  function snapshot() { return { inFlight, queued, lastSeq, queuedSeq: queued ? queuedSeq : null }; }
  return { request, snapshot };
}
