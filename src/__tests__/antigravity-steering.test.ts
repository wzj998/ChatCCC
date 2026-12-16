import { afterEach, describe, expect, it, vi } from "vitest";
import { startAntigravitySteering } from "../adapters/antigravity-steering.ts";
afterEach(() => vi.useRealTimers());
describe("Antigravity steering pump", () => {
  function setup(send = vi.fn(async (_text: string, _signal: AbortSignal) => {})) {
    const messages = ["first", "second"];
    const accepted = vi.fn(); const rejected = vi.fn(); const ended = vi.fn();
    const drain = vi.fn(() => messages.shift());
    const pump = startAntigravitySteering({ send, drain, accepted, rejected, ended });
    return { pump, send, drain, accepted, rejected, ended };
  }
  it("serializes steering and does not drain again before the receipt is consumed", async () => {
    vi.useFakeTimers(); const x = setup();
    await vi.advanceTimersByTimeAsync(100);
    expect(x.send).toHaveBeenCalledTimes(1);expect(x.accepted).toHaveBeenCalledWith("first");
    await vi.advanceTimersByTimeAsync(500);expect(x.drain).toHaveBeenCalledTimes(1);
    x.pump.acknowledged();await vi.advanceTimersByTimeAsync(100);
    expect(x.accepted).toHaveBeenLastCalledWith("second");
    x.pump.finish();expect(x.ended).toHaveBeenCalledTimes(1);x.pump.stop();
  });
  it("does not inject a request to enter read-only mode into an unrestricted turn", async () => {
    vi.useFakeTimers();const send=vi.fn(async()=>{}), rejected=vi.fn();
    const pump=startAntigravitySteering({drain:()=>"/plan inspect only",send,accepted:vi.fn(),rejected,ended:vi.fn()});
    await vi.advanceTimersByTimeAsync(200);expect(send).not.toHaveBeenCalled();expect(rejected).toHaveBeenCalledOnce();pump.stop();
  });
  it("returns rejected input once, disables retries, and leaves the original turn alive", async () => {
    vi.useFakeTimers();const x=setup(vi.fn(async()=>{throw Error("turn ended");}));
    await vi.advanceTimersByTimeAsync(500);
    expect(x.rejected).toHaveBeenCalledTimes(1);expect(x.drain).toHaveBeenCalledTimes(1);
    expect(x.accepted).not.toHaveBeenCalled();expect(x.ended).not.toHaveBeenCalled();
    x.pump.finish();expect(x.ended).toHaveBeenCalledTimes(1);x.pump.stop();
  });
  it("does not finish while a sent steering request is unresolved", async () => {
    vi.useFakeTimers();let resolve!:()=>void;
    const x=setup(vi.fn((_t,_s)=>new Promise<void>(r=>{resolve=r;})));
    await vi.advanceTimersByTimeAsync(100);x.pump.finish();expect(x.ended).not.toHaveBeenCalled();
    resolve();await vi.advanceTimersByTimeAsync(0);
    expect(x.accepted).toHaveBeenCalledWith("first");expect(x.ended).toHaveBeenCalledTimes(1);x.pump.stop();
  });
  it("does not expire pending input while the original turn is still working", async () => {
    vi.useFakeTimers();let active: AbortSignal | undefined;
    const x=setup(vi.fn((_t,s)=>{active=s;return new Promise<void>((_,reject)=>s.addEventListener("abort",()=>reject(Error("cancelled")),{once:true}));}));
    await vi.advanceTimersByTimeAsync(60_000);expect(active?.aborted).toBe(false);
    x.pump.finish();await vi.advanceTimersByTimeAsync(10_000);
    expect(x.rejected).toHaveBeenCalledTimes(1);expect(x.ended).toHaveBeenCalledTimes(1);x.pump.stop();
  });
  it("returns pending input on cancellation without polling more input", async () => {
    vi.useFakeTimers();const x=setup(vi.fn((_t,s)=>new Promise<void>((_,reject)=>s.addEventListener("abort",()=>reject(Error("aborted")),{once:true}))));
    await vi.advanceTimersByTimeAsync(100);x.pump.stop();await vi.advanceTimersByTimeAsync(500);
    expect(x.rejected).toHaveBeenCalledTimes(1);expect(x.send).toHaveBeenCalledTimes(1);expect(x.accepted).not.toHaveBeenCalled();
  });
});

describe("resident steering receipts",()=>{
  it("keeps a late acknowledgement on its original connection beyond the old deadline",async()=>{
    vi.useFakeTimers();
    let ack!:()=>void;let signal!:AbortSignal;
    const emit=vi.fn(),reject=vi.fn(),pending=vi.fn(),end=vi.fn();
    const pump=startAntigravitySteering({drain:()=>"once",send:(_,s)=>{signal=s;return new Promise<void>(r=>ack=r);},
      accepted:emit,rejected:reject,onPending:pending,ended:end});
    await vi.advanceTimersByTimeAsync(100);pump.finish();await vi.advanceTimersByTimeAsync(30_000);
    expect(pending).toHaveBeenCalledOnce();expect(end).not.toHaveBeenCalled();expect(signal.aborted).toBe(false);
    ack();await vi.advanceTimersByTimeAsync(0);expect(emit).toHaveBeenCalledOnce();
    expect(reject).not.toHaveBeenCalled();expect(end).toHaveBeenCalledOnce();pump.stop();
  });
  it.each([true,false])("separates explicit rejection from unknown delivery (%s)",async explicit=>{
    vi.useFakeTimers();const rejected=vi.fn(),uncertain=vi.fn();
    const pump=startAntigravitySteering({drain:()=>"message",send:async()=>{throw explicit?{code:-32000,message:"Cannot steer"}:Error("disconnect");},
      accepted:vi.fn(),rejected,uncertain,ended:vi.fn()});
    await vi.advanceTimersByTimeAsync(400);pump.finish();pump.stop();
    expect(rejected).toHaveBeenCalledTimes(explicit?1:0);expect(uncertain).toHaveBeenCalledTimes(explicit?0:1);
  });
});

it("holds an ambiguous server failure instead of replaying an input with side effects",async()=>{
  vi.useFakeTimers();const rejected=vi.fn(),uncertain=vi.fn();
  const pump=startAntigravitySteering({drain:()=>"work",send:async()=>{throw {code:-32000,message:"server disconnected"};},
    accepted:vi.fn(),rejected,uncertain,ended:vi.fn()});
  await vi.advanceTimersByTimeAsync(300);pump.finish();pump.stop();
  expect(uncertain).toHaveBeenCalledOnce();expect(rejected).not.toHaveBeenCalled();
});
