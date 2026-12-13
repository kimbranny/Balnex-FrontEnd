// Tiny, dependency-free "a wallet transaction is in progress" signal. The transaction runner marks the whole of signing, sending
// and confirming as active; anything that would open an UNRELATED wallet prompt (the launch lock's message signatures) waits for
// idle. State lives on globalThis so every copy of this module (and every test copy) sees the same counter.
// A mark older than MAX_HOLD_MS is ignored, so a runner that never returned can't block prompts forever.
export const MAX_HOLD_MS = 15 * 60 * 1000;
const shared = (globalThis.__balnexTxActivity ||= { marks: new Set(), listeners: new Set() });

const live = (now = Date.now()) => {
  for (const m of shared.marks) if (now - m.at > MAX_HOLD_MS) shared.marks.delete(m);
  return shared.marks.size;
};

export function beginTxActivity(now = Date.now()) {
  const mark = { at: now };
  shared.marks.add(mark);
  return function endTxActivity() {
    if (!shared.marks.delete(mark)) return;
    if (live() === 0) for (const fn of [...shared.listeners]) {
      try {
        fn();
      } catch {
        // A broken listener must not stop the others.
      }
    }
  };
}

export const isTxActive = (now = Date.now()) => live(now) > 0;

export function onTxIdle(fn) {
  shared.listeners.add(fn);
  return () => shared.listeners.delete(fn);
}
