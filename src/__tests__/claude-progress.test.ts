import {describe,it,expect} from "vitest";
import {normalizeSdkMessage} from "../adapters/claude-adapter.ts";
describe("Claude real stream progress",()=>{
 it.each(["thinking_delta","signature_delta"])("converts %s to a private reasoning heartbeat",type=>{
   const value=normalizeSdkMessage({type:"stream_event",event:{type:"content_block_delta",delta:{type,thinking:"private-thought",signature:"private-signature"}}});
   expect(value?.blocks).toEqual([{type:"agent_progress",phase:"reasoning"}]);
   expect(JSON.stringify(value)).not.toContain("private-");
 });
 it("treats text deltas as progress, not duplicated reply text",()=>{
  const events=[
   normalizeSdkMessage({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"Hello"}}}),
   normalizeSdkMessage({type:"assistant",message:{content:[{type:"text",text:"Hello"}]}}),
  ];
  expect(events[0]?.blocks).toEqual([{type:"agent_progress",phase:"responding"}]);
  expect(events.flatMap(x=>x?.blocks??[]).filter(x=>x.type==="text")).toEqual([{type:"text",text:"Hello"}]);
 });
 it("counts streamed tool arguments as actual response progress",()=>{
  expect(normalizeSdkMessage({type:"stream_event",event:{type:"content_block_delta",delta:{type:"input_json_delta",partial_json:'{"path":'}}})?.blocks)
   .toEqual([{type:"agent_progress",phase:"responding"}]);
 });
 it("recognizes a thinking block start and a complete redacted thinking block",()=>{
  expect(normalizeSdkMessage({type:"stream_event",event:{type:"content_block_start",content_block:{type:"thinking"}}})?.blocks)
   .toEqual([{type:"agent_progress",phase:"reasoning"}]);
  expect(normalizeSdkMessage({type:"assistant",message:{content:[{type:"thinking",thinking:""}]}})?.blocks)
   .toEqual([{type:"agent_progress",phase:"reasoning"}]);
 });
 it.each([
  {type:"ping"},
  {type:"content_block_delta",delta:{type:"thinking_delta",thinking:""}},
  {type:"content_block_delta",delta:{type:"text_delta",text:""}},
  {type:"content_block_delta",delta:{type:"signature_delta",signature:""}},
  {type:"content_block_delta",delta:{type:"unknown",text:"not progress"}},
 ])("does not manufacture work from pings, empty or unknown deltas (%s)",event=>{
  expect(normalizeSdkMessage({type:"stream_event",event})).toBeNull();
 });
 it("does not use a child agent's partial output as parent response progress",()=>{
  expect(normalizeSdkMessage({type:"stream_event",parent_tool_use_id:"parent",event:{type:"content_block_delta",delta:{type:"thinking_delta",thinking:"child"}}})).toBeNull();
 });
 it("separates compaction status from normal response progress",()=>{
  expect(normalizeSdkMessage({type:"system",subtype:"status",status:"compacting"})?.blocks).toEqual([{type:"agent_status",status:"compacting"}]);
  expect(normalizeSdkMessage({type:"system",subtype:"status",status:null})?.blocks).toEqual([{type:"agent_status",status:"responding"}]);
 });
});
