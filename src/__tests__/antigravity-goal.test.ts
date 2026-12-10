import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAntigravityGoalStore, createAntigravityGoalTextFilter, describeAntigravityGoal } from "../antigravity-goal.ts";
import { isManagedGoalTool } from "../managed-goal.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive:true,force:true}); });
function fixture() { const dir=mkdtempSync(join(tmpdir(),"anti-native-goal-"));dirs.push(dir);return {dir,store:createAntigravityGoalStore(dir)}; }

describe("Antigravity native goal records", () => {
  it("persists a native objective across reloads, without a managed round counter", () => {
    const {dir,store}=fixture();store.begin("session","ship tests");
    const record=createAntigravityGoalStore(dir).read("session");
    expect(record?.objective).toBe("ship tests");expect(record?.status).toBe("active");
    expect(record).not.toHaveProperty("rounds");expect(isManagedGoalTool("antigravity")).toBe(false);
    expect(describeAntigravityGoal(record,false)).toContain("未运行");
  });
  it("records cancellation as requested, never as acknowledged prematurely", () => {
    const {store}=fixture();const goal=store.begin("s","task");store.requestCancel("s");
    expect(store.read("s")?.status).toBe("cancel_requested");
    expect(() => store.clearEnded("s")).toThrow("尚未确认");
    store.setStatus("s",goal.id,"cancelled");store.clearEnded("s");expect(store.read("s")).toBeNull();
  });
  it("fences late old completions and preserves confirmed terminal state", () => {
    const {store}=fixture();const old=store.begin("s","old");const latest=store.begin("s","new");
    store.setStatus("s",old.id,"complete");expect(store.read("s")?.status).toBe("active");
    store.setStatus("s",latest.id,"complete");store.setStatus("s",latest.id,"error");
    store.requestCancel("s");expect(store.read("s")?.status).toBe("complete");
  });
  it("keeps interrupted, error and unconfirmed outcomes explicit", () => {
    const {store}=fixture();for(const status of ["interrupted","error","unconfirmed"] as const) {
      const goal=store.begin("s","task");store.setStatus("s",goal.id,status);expect(store.read("s")?.status).toBe(status);
    }
  });
  it("rejects empty/oversized objectives and damaged records without silently resetting them", () => {
    const {dir,store}=fixture();expect(()=>store.begin("s"," ")).toThrow();expect(()=>store.begin("s","x".repeat(4001))).toThrow();
    store.begin("s","ok");const file=join(dir,readdirSync(dir)[0]);writeFileSync(file,"broken");
    expect(()=>store.read("s")).toThrow("状态损坏");expect(readFileSync(file,"utf8")).toBe("broken");
  });
  it("does not claim an external CLI goal is absent when there is no local record", () => {
    expect(describeAntigravityGoal(null,false)).toContain("无法据此确认");
  });
});
describe("Native goal marker stream filter", () => {
  it.each(["complete","cancelled"] as const)("handles %s marker split at every character without duplicate text", status => {
    const token=status==="complete"?"<!-- GOAL_COMPLETE -->":"<!-- GOAL_CANCELLED -->";
    const filter=createAntigravityGoalTextFilter();let text="";
    for(const char of "before\n"+token+"\nafter")text+=filter.feed(char);
    text+=filter.flush();expect(text).toBe("before\n\nafter");expect(filter.terminal).toBe(status);
  });
  it("preserves ordinary HTML comments and incomplete marker text", () => {
    const filter=createAntigravityGoalTextFilter();
    const body="hello <!-- normal comment --> <!-- GOAL_COMP";
    expect(filter.feed(body)+filter.flush()).toBe(body);expect(filter.terminal).toBeUndefined();
  });
  it("never treats ordinary completion prose as a native acknowledgement", () => {
    const filter=createAntigravityGoalTextFilter();expect(filter.feed("All done and cancelled.")).toBe("All done and cancelled.");
    expect(filter.terminal).toBeUndefined();
  });
});
