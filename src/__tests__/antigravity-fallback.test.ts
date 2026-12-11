import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { normalizeAntigravityModels, isAntigravityAdmissionFailure, isSameAntigravityModel } from "../antigravity-fallback.ts";
import { getAllModelsForTool, config } from "../config.ts";

describe("Antigravity primary/alternative configuration",()=>{
  it("defaults to Neon and Carbon and preserves explicit CLI/disable blanks",()=>{
    expect(normalizeAntigravityModels({})).toEqual({model:"gemini-4-neon",alternativeModel:"gemini-4-carbon"});
    expect(normalizeAntigravityModels({model:"",alternativeModel:""})).toEqual({model:"",alternativeModel:""});
    expect(normalizeAntigravityModels({model:" gemini-4-neon ",alternativeModel:" gemini-4-carbon "})).toEqual({model:"gemini-4-neon",alternativeModel:"gemini-4-carbon"});
  });
  it("lists both configured models without duplicates",()=>{
    const value={...config,antigravity:{enabled:true,defaultAgent:false,path:"agy",model:"gemini-4-neon",alternativeModel:"gemini-4-carbon"}};
    expect(getAllModelsForTool("antigravity",value)).toEqual(["gemini-4-neon","gemini-4-carbon"]);
    value.antigravity.alternativeModel="gemini-4-neon";
    expect(getAllModelsForTool("antigravity",value)).toEqual(["gemini-4-neon"]);
  });
  it("places fresh-install defaults at the actual sample top level, not in stream-log settings",()=>{
    const sample=JSON.parse(readFileSync("config.sample.json","utf8"));
    expect(sample.antigravity).toMatchObject({model:"gemini-4-neon",alternativeModel:"gemini-4-carbon"});
    expect(sample.rawStreamLogs.antigravity).toBeUndefined();
  });
  it("recognizes a configured alternative already selected at an effort level",()=>{
    expect(isSameAntigravityModel("gemini-4-carbon-high","gemini-4-carbon")).toBe(true);
    expect(isSameAntigravityModel("gemini-4-neon-high","gemini-4-carbon")).toBe(false);
  });
});
describe("Fail-closed admission error classification",()=>{
  it.each([{status:429},{statusCode:503},{code:529},{data:{status:"429"}},{message:"rpc code=RESOURCE_EXHAUSTED quota exceeded"},{message:"HTTP 503 service unavailable"},{message:"model_unavailable capacity exhausted"}])("accepts explicit admission rejection %j",error=>{
    expect(isAntigravityAdmissionFailure(error)).toBe(true);
  });
  it.each([{message:"request timed out, HTTP 503"},{name:"AbortError",status:429},{name:"CanceledError",status:429},{name:"TimeoutError",status:503},{message:"UNAUTHENTICATED quota exhausted"},{status:403,message:"quota exceeded"},{message:"invalid request RESOURCE_EXHAUSTED"},{message:"permission denied 503"},{message:"model not found"},{message:"ECONNRESET"},{message:"socket hang up"},{message:"request id 429 needs review"},{message:"context length exceeded"},{status:408,message:"service unavailable"},{status:504,message:"service unavailable"},{status:502,message:"overloaded"},null,"429"])("never retries ambiguous/terminal failure %j",error=>{
    expect(isAntigravityAdmissionFailure(error)).toBe(false);
  });
});
