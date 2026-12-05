import { describe, expect, it, vi } from "vitest";
import { createAvatarUpdateQueue } from "../avatar-update-queue.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
describe("Latest avatar write queue", () => {
  it("does not let a delayed old preparation block or overwrite a new state", async () => {
    const update = createAvatarUpdateQueue(), old = deferred<string>(), writes: string[] = [];
    const idle = update("chat", () => old.promise, async v => { writes.push(v); });
    await update("chat", async () => "busy", async v => { writes.push(v); });
    old.resolve("idle"); await idle;
    expect(writes).toEqual(["busy"]);
  });
  it("coalesces obsolete queued states while serializing an in-flight PUT", async () => {
    const update = createAvatarUpdateQueue(), gate = deferred(), started = deferred(), writes: string[] = [];
    const first = update("chat", async () => "first", async v => { started.resolve(); await gate.promise; writes.push(v); });
    await started.promise;
    const middle = update("chat", async () => "idle", async v => { writes.push(v); });
    const latest = update("chat", async () => "busy", async v => { writes.push(v); });
    gate.resolve(); await Promise.all([first, middle, latest]);
    expect(writes).toEqual(["first", "busy"]);
  });
  it("isolates different chat queues", async () => {
    const update = createAvatarUpdateQueue(), gate = deferred(), started = deferred(), writes: string[] = [];
    const first = update("a", async () => "a", async v => { started.resolve(); await gate.promise; writes.push(v); });
    await started.promise;
    await update("b", async () => "b", async v => { writes.push(v); });
    expect(writes).toEqual(["b"]); gate.resolve(); await first;
  });
  it("continues after a rejected in-flight write", async () => {
    const update = createAvatarUpdateQueue(), gate = deferred(), started = deferred(), writes: string[] = [];
    const first = update("a", async () => "old", async () => { started.resolve(); await gate.promise; });
    const rejected = expect(first).rejects.toThrow("failed PUT");
    await started.promise;
    const second = update("a", async () => "new", async v => { writes.push(v); });
    gate.reject(new Error("failed PUT")); await rejected; await second;
    expect(writes).toEqual(["new"]);
  });
  it("recovers after preparation failure and releases the chat entry", async () => {
    const update = createAvatarUpdateQueue(), write = vi.fn(async (_v: string) => {});
    await expect(update("a", async () => { throw new Error("render failure"); }, write)).rejects.toThrow("render failure");
    await update("a", async () => "new", write); expect(write).toHaveBeenCalledWith("new");
  });
  it("skips work when the lifetime guard is invalid before preparation", async () => {
    const update = createAvatarUpdateQueue(), prepare = vi.fn(async () => "old"), write = vi.fn(async () => {});
    await update("a", prepare, write, () => false);
    expect(prepare).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  });
  it("rechecks a guard after preparation", async () => {
    const update = createAvatarUpdateQueue(), gate = deferred<string>(), write = vi.fn(async () => {});
    let valid = true; const job = update("a", () => gate.promise, write, () => valid);
    valid = false; gate.resolve("old"); await job; expect(write).not.toHaveBeenCalled();
  });
  it("rechecks a guard after waiting behind a remote write", async () => {
    const update = createAvatarUpdateQueue(), gate = deferred(), started = deferred(), prepared = deferred(), write = vi.fn(async () => {});
    const first = update("a", async () => "first", async () => { started.resolve(); await gate.promise; });
    await started.promise;
    let valid = true;
    const next = update("a", async () => { prepared.resolve(); return "old"; }, write, () => valid);
    await prepared.promise; await Promise.resolve(); valid = false; gate.resolve();
    await Promise.all([first, next]); expect(write).not.toHaveBeenCalled();
  });
});
