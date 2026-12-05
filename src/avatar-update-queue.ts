/** Last intent wins while preparing; remote writes are serialized per chat.
 * Entries live only until all preparations/writes settle, so chat churn is bounded.
 */
export function createAvatarUpdateQueue() {
  type State = { latest: symbol; tail: Promise<void>; pending: number };
  const chats = new Map<string, State>();
  return async function update<T>(
    chatId: string,
    prepare: () => Promise<T>,
    apply: (value: T) => Promise<void>,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    if (!isCurrent()) return;
    const intent = Symbol("avatar");
    const state = chats.get(chatId) ?? { latest: intent, tail: Promise.resolve(), pending: 0 };
    state.latest = intent;
    state.pending++;
    chats.set(chatId, state);
    const current = () => state.latest === intent && isCurrent();
    try {
      // A slow superseded quota lookup must not block a newer working avatar.
      const value = await prepare();
      if (!current()) return;
      const write = state.tail.catch(() => {}).then(async () => {
        if (current()) await apply(value);
      });
      state.tail = write;
      await write;
    } finally {
      state.pending--;
      if (state.pending === 0 && chats.get(chatId) === state) chats.delete(chatId);
    }
  };
}
