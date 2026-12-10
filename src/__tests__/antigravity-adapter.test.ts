import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravityGoalStore } from "../antigravity-goal.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
}));

import { createAntigravityAdapter } from "../adapters/antigravity-adapter.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  spawn.mockReset();
});

describe("Antigravity ACP adapter", () => {
  it.each([
    { options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }, { optionId: "once", name: "Once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }], expected: { outcome: "selected", optionId: "always" } },
    { options: [{ optionId: "once", name: "Once", kind: "allow_once" }], expected: { outcome: "selected", optionId: "once" } },
    { options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }], expected: { outcome: "cancelled" } },
    { options: [], expected: { outcome: "cancelled" } },
    { options: [{ optionId: "always", name: "Always", kind: "allow_always" }], expected: { outcome: "cancelled" }, readOnly: true },
    { options: [{ optionId: "always", name: "Always", kind: "allow_always" }], expected: { outcome: "selected", optionId: "always" }, noApiKey: true },
  ])("authenticates, auto-approves an offered allow option, and streams its reply ($expected)", async ({ options, expected, readOnly = false, noApiKey = false }) => {
    vi.stubEnv("GEMINI_API_KEY", noApiKey ? "" : "unit-test-key");
    const permissions: unknown[] = [];
    const requests: Array<{ method: string; params: unknown }> = [];
    spawn.mockImplementation(() => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const process = Object.assign(new PassThrough(), { stdin, stdout, stderr });
      const send = (message: object) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      createInterface({ input: stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (!method) {
          if (id === 99) permissions.push(JSON.parse(line).result);
          return;
        }
        requests.push({ method, params });
        if (method === "initialize") {
          send({ id, result: { protocolVersion: 1, authMethods: [{ id: "gemini-api-key", name: "API" }, { id: "oauth-personal", name: "Google" }], agentCapabilities: { sessionCapabilities: { resume: {} } } } });
        } else if (method === "session/resume") {
          send({ id, result: { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } } });
        } else if (method === "session/new") {
          send({ id, result: { sessionId: "agy-test-session" } });
        } else if (method === "session/prompt") {
          send({
            id: 99,
            method: "session/request_permission",
            params: { sessionId: params.sessionId, toolCall: { toolCallId: "call" }, options },
          });
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好" } },
            },
          });
          send({ id, result: { stopReason: "end_turn" } });
        } else {
          send({ id, result: {} });
        }
      });
      return process;
    });

    const store = { get: vi.fn(), set: vi.fn() };
    const adapter = createAntigravityAdapter({ enabled: true, store });
    const cwd = process.cwd();
    const { sessionId } = await adapter.createSession(cwd);
    const input = readOnly ? "/plan Say hi" : "Say hi";
    const blocks = [];
    for await (const message of adapter.prompt(sessionId, input, cwd)) {
      blocks.push(...message.blocks);
    }

    expect(blocks).toEqual([{ type: "text", text: "你好" }]);
    expect(permissions).toEqual([{ outcome: expected }]);
    expect(store.set).toHaveBeenCalledWith(sessionId, { cwd });
    expect(requests.filter((request) => request.method === "authenticate")).toEqual([
      { method: "authenticate", params: { methodId: noApiKey ? "oauth-personal" : "gemini-api-key" } },
      { method: "authenticate", params: { methodId: noApiKey ? "oauth-personal" : "gemini-api-key" } },
    ]);
    expect(requests).toContainEqual({ method: "session/resume", params: { sessionId, cwd, mcpServers: [] } });
    expect(requests).toContainEqual({
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: input }] },
    });
    expect(spawn).toHaveBeenLastCalledWith("agy", readOnly ? ["acp", "--sandbox"] : ["acp", "--dangerously-skip-permissions"], expect.objectContaining({ cwd, shell: false }));
  });
});

describe("Antigravity same-connection steering", () => {
  it.each([false,true])("sends runtime input through the live prompt connection (reject=%s)", async rejectSteer => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const requests: any[] = [];
    spawn.mockImplementation(() => {
      const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
      const proc=Object.assign(new PassThrough(),{stdin,stdout,stderr});
      const send=(x:object)=>stdout.write(JSON.stringify({jsonrpc:"2.0",...x})+"\n");
      let rootId: number | undefined;
      createInterface({input:stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);if(!method)return;
        requests.push({id,method,params});
        if(method==="initialize")send({id,result:{protocolVersion:1,authMethods:[{id:"oauth-personal",name:"Google"}],agentCapabilities:{sessionCapabilities:{resume:{}}}}});
        else if(method==="session/new")send({id,result:{sessionId:"steer-session"}});
        else if(method==="session/prompt" && params.prompt[0].text==="original") {
          rootId=id;
          send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"working"}}}});
        } else if(method==="session/prompt") {
          if(rejectSteer)send({id,error:{code:-32000,message:"Cannot steer"}});else send({id,result:{stopReason:"end_turn"}});
          send({id:rootId,result:{stopReason:"end_turn"}});
        } else send({id,result:{}});
      });
      return proc;
    });
    const store={get:vi.fn(),set:vi.fn()};
    const a=createAntigravityAdapter({enabled:true,store});
    const sid=(await a.createSession(process.cwd())).sessionId;
    const drain=vi.fn().mockReturnValueOnce("followup").mockReturnValue(undefined);
    const rejected=vi.fn(),events:any[]=[];
    for await(const message of a.prompt(sid,"original",process.cwd(),undefined,{drainInput:drain,onInjectionRejected:rejected}))events.push(...message.blocks);
    expect(spawn).toHaveBeenCalledTimes(2); // create + one prompt process, no extra steering process
    const prompts=requests.filter(x=>x.method==="session/prompt");
    expect(prompts.map(x=>x.params.sessionId)).toEqual([sid,sid]);
    expect(prompts.map(x=>x.params.prompt[0].text)).toEqual(["original","followup"]);
    expect(events.filter(x=>x.type==="input_injected")).toEqual(rejectSteer?[]:[{type:"input_injected",text:"followup"}]);
    expect(rejected).toHaveBeenCalledTimes(rejectSteer?1:0);
  });
});

describe("Antigravity explicit model and thinking level",()=>{
 it.each([false,true])("pins Neon/High and rejects unadvertised models (invalid=%s)",async invalid=>{
  vi.stubEnv("GEMINI_API_KEY","");
  const requests:any[]=[];
  const config=(model="gemini-4-hydrogen",effort="medium")=>[
   {id:"model",name:"Model",type:"select",currentValue:model,options:[{value:"gemini-4-hydrogen",name:"Hydrogen"},{value:"gemini-4-neon",name:"Neon"}]},
   {id:"thought_level",name:"Thinking",type:"select",currentValue:effort,options:[{value:"medium",name:"Medium"},{value:"high",name:"High"}]}
  ];
  spawn.mockImplementation(()=>{
   const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
   const send=(x:object)=>stdout.write(JSON.stringify({jsonrpc:"2.0",...x})+"\n");
   createInterface({input:stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line);if(!method)return;requests.push({method,params});
    if(method==="initialize")send({id,result:{protocolVersion:1,authMethods:[{id:"oauth-personal",name:"Google"}],agentCapabilities:{sessionCapabilities:{resume:{}}}}});
    else if(method==="session/new"||method==="session/resume")send({id,result:{sessionId:"pinned-session",models:{currentModelId:"gemini-4-hydrogen-high",availableModels:[{modelId:"gemini-4-neon-high",name:"Neon High"}]},configOptions:config()}});
    else if(method==="session/set_config_option")send({id,result:{configOptions:config("gemini-4-neon",params.configId==="thought_level"?params.value:"medium")}});
    else if(method==="session/prompt"){send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OK"}}}});send({id,result:{stopReason:"end_turn"}});}
    else send({id,result:{}});
   });return Object.assign(new PassThrough(),{stdin,stdout,stderr});
  });
  const store={get:vi.fn(),set:vi.fn()};
  const a=createAntigravityAdapter({enabled:true,model:invalid?"unknown-model":"gemini-4-neon",effort:"high",store});
  if(invalid) {
    await expect(a.createSession(process.cwd())).rejects.toThrow("所选配置");
    expect(requests.some(x=>x.method==="session/prompt")).toBe(false);
    return;
  }
  const sid=(await a.createSession(process.cwd())).sessionId;
  for await(const _ of a.prompt(sid,"hello",process.cwd())){}
  expect(requests.filter(x=>x.method==="session/set_config_option").map(x=>[x.params.configId,x.params.value])).toEqual([["model","gemini-4-neon"],["thought_level","high"],["model","gemini-4-neon"],["thought_level","high"]]);
  expect(store.set).toHaveBeenLastCalledWith(sid,{cwd:process.cwd(),model:"gemini-4-neon-high"});
 });
});

describe("Antigravity native Goal wire integration", () => {
  async function fixture({advertised=true, reply="done\n<!-- GOAL_COMPLETE -->", stopReason="end_turn", persistenceFailure=false, cancelled=false}={}) {
    const dir=mkdtempSync(join(tmpdir(),"anti-goal-adapter-")), requests:any[]=[];
    const goals=createAntigravityGoalStore(dir);vi.stubEnv("GEMINI_API_KEY","");
    spawn.mockImplementation(()=>{
      const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
      const send=(x:object)=>stdout.write(JSON.stringify({jsonrpc:"2.0",...x})+"\n");
      createInterface({input:stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);if(!method)return;requests.push({method,params});
        if(method==="initialize")send({id,result:{protocolVersion:1,authMethods:[{id:"oauth-personal",name:"Google"}],agentCapabilities:{sessionCapabilities:{resume:{}}}}});
        else if(method==="session/resume"){
          send({id,result:{}});
          send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:advertised?[{name:"goal",description:"native"}]:[]}}});
        } else if(method==="session/prompt"){
          for(const text of reply)send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
          send({id,result:{stopReason}});
        } else send({id,result:{}});
      });
      return Object.assign(new PassThrough(),{stdin,stdout,stderr});
    });
    const goalStore=persistenceFailure?{...goals,setStatus:()=>{throw new Error("goal disk failure");}}:goals;
    const adapter=createAntigravityAdapter({enabled:true,store:{get:vi.fn(),set:vi.fn()},goalStore});
    if(cancelled)goals.begin("goal-test","old task");
    return {adapter,goals,requests,clean:()=>rmSync(dir,{recursive:true,force:true})};
  }
  it("puts native /goal first while preserving the entire wrapped prompt and strips split native markers", async()=>{
    const f=await fixture();try{
      const wrapped="[IM capabilities]\n[User message]\n/goal ship tests\n[/User message]",blocks:any[]=[];
      for await(const m of f.adapter.prompt("goal-test",wrapped,process.cwd(),undefined,{nativeGoal:{action:"start",objective:"ship tests"}}))blocks.push(...m.blocks);
      const wire=f.requests.find(x=>x.method==="session/prompt").params.prompt[0].text;
      expect(wire.startsWith("/goal ship tests\n\n")).toBe(true);expect(wire).toContain(wrapped);
      expect(blocks.filter(x=>x.type==="text").map(x=>x.text).join("")).toBe("done\n");
      expect(f.goals.read("goal-test")?.status).toBe("complete");
      expect(f.requests.filter(x=>x.method==="session/prompt")).toHaveLength(1);
    }finally{f.clean();}
  });
  it("fails closed if ACP does not advertise native Goal, instead of sending a plain prompt",async()=>{
    const f=await fixture({advertised:false});try{
      await expect(async()=>{for await(const _ of f.adapter.prompt("goal-test","task",process.cwd(),undefined,{nativeGoal:{action:"start",objective:"task"}})){} }).rejects.toThrow("未提供原生");
      expect(f.requests.some(x=>x.method==="session/prompt")).toBe(false);expect(f.goals.read("goal-test")).toBeNull();
    }finally{f.clean();}
  });
  it.each(["done","max_tokens"])("does not call %s a confirmed completion without a marker/end_turn",async stop=>{
    const f=await fixture({reply:stop==="done"?"all done":"<!-- GOAL_COMPLETE -->",stopReason:stop==="done"?"end_turn":"max_tokens"});try{
      const run=async()=>{for await(const _ of f.adapter.prompt("goal-test","task",process.cwd(),undefined,{nativeGoal:{action:"start",objective:"task"}})){}};
      if(stop==="done"){await run();expect(f.goals.read("goal-test")?.status).toBe("unconfirmed");}
      else{await expect(run()).rejects.toThrow("提前结束");expect(f.goals.read("goal-test")?.status).toBe("error");}
    }finally{f.clean();}
  });
  it("uses a normal cancellation request, not another /goal, and waits for the native cancel marker",async()=>{
    const f=await fixture({reply:"Cancelled\n<!-- GOAL_CANCELLED -->",cancelled:true});try{
      for await(const _ of f.adapter.prompt("goal-test","cancel please",process.cwd(),undefined,{nativeGoal:{action:"cancel"}})){}
      const wire=f.requests.find(x=>x.method==="session/prompt").params.prompt[0].text;
      expect(wire).toMatch(/^Stop and cancel/);expect(wire).not.toMatch(/^\/goal/);
      expect(f.goals.read("goal-test")?.status).toBe("cancelled");
    }finally{f.clean();}
  });
  it("records /stop interruption without inventing native cancellation",async()=>{
    const f=await fixture({reply:"running"});const controller=new AbortController();
    try{
      const run=async()=>{
        for await(const _ of f.adapter.prompt("goal-test","task",process.cwd(),controller.signal,{nativeGoal:{action:"start",objective:"task"}})){controller.abort();}
      };
      await expect(run()).rejects.toBeDefined();expect(f.goals.read("goal-test")?.status).toBe("interrupted");
    }finally{f.clean();}
  });
  it("releases the native process scope even if goal-state persistence fails",async()=>{
    const f=await fixture({persistenceFailure:true});try{
      const run=async()=>{for await(const _ of f.adapter.prompt("goal-test","task",process.cwd(),undefined,{nativeGoal:{action:"start",objective:"task"}})){}};
      await expect(run()).rejects.toThrow("goal disk failure");
      await expect(run()).rejects.not.toThrow("仍在执行");
    }finally{f.clean();}
  });
});

describe("Native Goal cancellation acknowledgement",()=>{
  it.each([false,true])("tracks same-connection cancellation, not a failed steering acknowledgement (reject=%s)",async reject=>{
    const dir=mkdtempSync(join(tmpdir(),"anti-goal-live-cancel-"));const goals=createAntigravityGoalStore(dir);
    const requests:any[]=[];vi.stubEnv("GEMINI_API_KEY","");
    spawn.mockImplementation(()=>{
      const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
      const send=(x:object)=>stdout.write(JSON.stringify({jsonrpc:"2.0",...x})+"\n");let root:any;
      createInterface({input:stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);if(!method)return;requests.push({method,params});
        if(method==="initialize")send({id,result:{protocolVersion:1,authMethods:[{id:"oauth-personal",name:"Google"}],agentCapabilities:{sessionCapabilities:{resume:{}}}}});
        else if(method==="session/resume"){
          send({id,result:{}});
          send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name:"goal",description:"native"}]}}});
        }else if(method==="session/prompt"&&params.prompt[0].text.startsWith("/goal ")){
          root=id;
          send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready"}}}});
        }else if(method==="session/prompt"){
          send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:" cancelled<!-- GOAL_CANCELLED -->"}}}});
          send({id:root,result:{stopReason:"end_turn"}});
          if(reject)send({id,error:{code:-32000,message:"cancel request failed"}});
          else send({id,result:{stopReason:"end_turn"}});
        }else send({id,result:{}});
      });return Object.assign(new PassThrough(),{stdin,stdout,stderr});
    });
    try{
      const adapter=createAntigravityAdapter({enabled:true,store:{get:vi.fn(),set:vi.fn()},goalStore:goals});
      const rejected=vi.fn(),drain=vi.fn().mockReturnValueOnce("Stop and cancel the current goal.").mockReturnValue(undefined);
      for await(const _ of adapter.prompt("live-goal","wrapped task",process.cwd(),undefined,{nativeGoal:{action:"start",objective:"wait for cancel"},drainInput:drain,onInjectionRejected:rejected})){}
      expect(requests.filter(x=>x.method==="session/prompt")).toHaveLength(2);
      expect(goals.read("live-goal")?.status).toBe(reject?"unconfirmed":"cancelled");
      expect(rejected).toHaveBeenCalledTimes(reject?1:0);
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
