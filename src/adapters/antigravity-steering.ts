interface SteeringOptions {
  drain: () => string | undefined;
  send: (text: string, signal: AbortSignal) => Promise<void>;
  accepted: (text: string) => void;
  rejected: () => void;
  ended: () => void;
  finishTimeoutMs?: number;
  /** In resident mode a timeout is NOT evidence that ACP rejected a message. */
  onPending?: () => void;
  uncertain?: () => void;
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
    const readOnly = /^\/(plan|ask)(?:\s|$)/i.test(original.trimStart());
    let submitted = false;
    void Promise.resolve()
      .then(() => {
        if (readOnly) throw new Error("Read-only input requires a new turn");
        if (stopped) throw new Error("Stopped before submission");
        submitted = true;
        return options.send(input, controller.signal);
      })
      .then(() => {
        // Do not requeue an acknowledged message even if the consumer stopped.
        if (stopped) return;
        receiptPending = true;
        options.accepted(input);
      })
      .catch((error: unknown) => {
        failed = true;
        const code = (error as { code?: unknown })?.code;
        const explicitRejection =
          [-32600, -32601, -32602].includes(Number(code)) ||
          (code === -32000 &&
            /cannot steer|not accepted|no active (?:turn|prompt)|not running/i.test(
              String((error as { message?: unknown })?.message ?? ""),
            ));
        if (submitted && options.uncertain && !explicitRejection) options.uncertain();
        else options.rejected();
      })
      .finally(() => {
        pending = false;
        finishIfIdle();
      });
  };
  const timer = setInterval(poll, 100);
  timer.unref?.();
  return {
    acknowledged() {
      receiptPending = false;
    },
    finish() {
      finished = true;
      clearInterval(timer);
      if (pending) {
        // Resident sessions keep the borrowed input in flight for late receipts.
        finishTimer = setTimeout(
          () => (options.onPending ? options.onPending() : controller.abort()),
          options.finishTimeoutMs ?? 10_000,
        );
        finishTimer.unref?.();
      }
      finishIfIdle();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      if (finishTimer) clearTimeout(finishTimer);
      controller.abort();
    },
  };
}
