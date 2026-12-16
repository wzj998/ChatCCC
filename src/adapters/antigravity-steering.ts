interface SteeringOptions {
  drain: () => string | undefined;
  send: (text: string, signal: AbortSignal) => Promise<void>;
  accepted: (text: string) => void;
  rejected: () => void;
  ended: () => void;
  finishTimeoutMs?: number;
}

/** One borrowed queue item at a time; acknowledgement belongs to the UI consumer. */
export function startAntigravitySteering(options: SteeringOptions) {
  let finished = false;
  let stopped = false;
  let failed = false;
  let pending = false;
  let receiptPending = false;
  let ended = false;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const finishIfIdle = () => {
    if (finished && !pending && !ended) {
      ended = true;
      if (finishTimer) clearTimeout(finishTimer);
      options.ended();
    }
  };
  const poll = () => {
    if (finished || stopped || failed || pending || receiptPending) return;
    const input = options.drain();
    if (!input) return;
    pending = true;
    // A /plan or /ask arriving during ordinary execution must become a fresh
    // read-only turn, not silently inherit the running turn's permissions.
    const original = /\[User message\]\n([\s\S]*?)\n\[\/User message\]/.exec(input)?.[1] ?? input;
    const readOnly = /^\/(plan|ask)(?:\s|$)/.test(original.trimStart());
    void Promise.resolve().then(() => {
      if (readOnly) throw new Error("Read-only input requires a new turn");
      return options.send(input, controller.signal);
    }).then(() => {
      if (stopped) throw new Error("Steering stopped before acknowledgement");
      receiptPending = true;
      options.accepted(input);
    }).catch(() => {
      failed = true;
      options.rejected();
    }).finally(() => {
      pending = false;
      finishIfIdle();
    });
  };
  const timer = setInterval(poll, 100);
  timer.unref?.();
  return {
    acknowledged() { receiptPending = false; },
    finish() {
      finished = true;
      clearInterval(timer);
      if (pending) {
        // Bound cleanup only after the original turn has actually ended.
        finishTimer = setTimeout(() => controller.abort(), options.finishTimeoutMs ?? 10_000);
        finishTimer.unref?.();
      }
      finishIfIdle();
    },
    stop() { stopped = true; clearInterval(timer); if (finishTimer) clearTimeout(finishTimer); controller.abort(); },
  };
}
