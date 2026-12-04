import {describe,it,expect,vi} from "vitest";
import { normalizeClaudeSdkModule } from "../adapters/claude-adapter.ts";
describe("Claude SDK stable query compatibility",()=>{
 function fixture(){
  const close=vi.fn();
  const query=vi.fn((_args:unknown)=>Object.assign((async function*(){yield {type:"system",subtype:"init",session_id:"sid"};yield {type:"result",subtype:"success",session_id:"sid"};})(),{close}));
  return {query,close,getSessionInfo:vi.fn(async()=>undefined)};
 }
 it("bridges create/send/stream without adding an external CLI path",async()=>{
  const m=fixture(),sdk=normalizeClaudeSdkModule(m);const options={cwd:"workspace",model:"model",permissionMode:"plan"};
  const s=sdk.unstable_v2_createSession(options);expect(m.query).not.toHaveBeenCalled();
  await s.send("hello");const messages=[];for await(const x of s.stream())messages.push(x);
  expect(m.query).toHaveBeenCalledWith({prompt:"hello",options:{...options,includePartialMessages:true}});
  expect(messages).toHaveLength(2);s.close();s.close();expect(m.close).toHaveBeenCalledOnce();
 });
 it("resumes the exact session and preserves permission and cancellation options",async()=>{
  const m=fixture(),sdk=normalizeClaudeSdkModule(m);const controller=new AbortController();
  const s=sdk.unstable_v2_resumeSession("resume-id",{abortController:controller,permissionMode:"plan"});
  await s.send("continue");expect(m.query).toHaveBeenCalledWith({prompt:"continue",options:{abortController:controller,permissionMode:"plan",includePartialMessages:true,resume:"resume-id"}});
  s.close();
 });
 it("retains the legacy V2 implementation unchanged",()=>{
  const legacy={unstable_v2_createSession:vi.fn(),unstable_v2_resumeSession:vi.fn(),getSessionInfo:vi.fn()};
  expect(normalizeClaudeSdkModule(legacy)).toBe(legacy);
 });
 it("rejects missing APIs and invalid send lifecycles",async()=>{
  expect(()=>normalizeClaudeSdkModule({query:()=>{}})).toThrow();
  const m=fixture(),s=normalizeClaudeSdkModule(m).unstable_v2_createSession({});
  s.close();await expect(s.send("hello")).rejects.toThrow();
  const s2=normalizeClaudeSdkModule(m).unstable_v2_createSession({});
  await s2.send("first");await expect(s2.send("second")).rejects.toThrow();s2.close();
 });
});
