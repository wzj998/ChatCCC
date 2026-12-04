import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENGINE_SPECS, CLAUDE_ENGINE_VERSION } from "../engines/engine-specs.ts";
const dirs: string[]=[];
afterEach(async()=>{for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
async function fixture(source:string) {
 const dir=await mkdtemp(join(tmpdir(),"claude-sdk-contract-"));dirs.push(dir);
 const pkg=join(dir,"node_modules","@anthropic-ai","claude-agent-sdk");
 await mkdir(pkg,{recursive:true});await writeFile(join(pkg,"sdk.mjs"),source,"utf8");return dir;
}
describe("Claude SDK engine contract",()=>{
 const spec=ENGINE_SPECS.find(x=>x.id==="claude")!;
 it("pins the tested SDK release separately from the global CLI",()=>{
   expect(CLAUDE_ENGINE_VERSION).toBe("0.3.336");
   expect(spec.packages["@anthropic-ai/claude-agent-sdk"]).toBe(CLAUDE_ENGINE_VERSION);
 });
 it("rejects an importable SDK lacking required session APIs before activation",async()=>{
   const dir=await fixture("export const version='incompatible';");
   await expect(spec.verifyRuntime!(dir)).rejects.toThrow(/会话接口/);
 });
 it("accepts the current stable query API",async()=>{
   const dir=await fixture("export function query(){};export function getSessionInfo(){}");
   await expect(spec.verifyRuntime!(dir)).resolves.toBeUndefined();
 });
});
