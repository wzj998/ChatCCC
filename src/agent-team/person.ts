import { isAgentTool, type AgentTool } from "../agent-tool.ts";

/** A position belongs to the Feishu group, not the replaceable CLI session. */
export interface Person {
  ownerId: string;
  workspace: string;
  role: string;
  duties: string;
}

export type Position = Pick<Person, "role" | "duties">;

export function parsePosition(input: string): Position {
  const text = input.trim().replace(/\s+/g, " ");
  const [role, ...rest] = text.split(" ");
  const duties = rest.join(" ");
  if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_.+·-]{0,31}$/u.test(role)) {
    throw new Error("岗位需为 1–32 个字符，以文字或数字开头，不含空格。");
  }
  if (duties.length > 500 || /[\p{Cc}\p{Cf}\[\]<>]/u.test(duties)) {
    throw new Error("职责限 500 字，不能包含控制字符、方括号或尖括号。");
  }
  return { role, duties };
}

export function parseNewPerson(input: string): { position: Position; tool?: AgentTool } {
  const args = input.trim().split(/\s+/);
  let tool: AgentTool | undefined;
  if (args[0]?.toLowerCase() === "--agent") {
    args.shift();
    const option = args.shift()?.toLowerCase();
    const id = option === "anti" ? "antigravity" : option;
    if (!isAgentTool(id)) throw new Error("请在 --agent 后指定有效的 Agent。");
    tool = id;
  }
  return { position: parsePosition(args.join(" ") || "项目助理"), tool };
}

export function describePerson(person: Position): string {
  return "岗位：" + person.role + "\n职责：" + (person.duties || "按岗位处理用户交办的任务");
}

export function personContext(person: Person): string {
  return [
    "[ChatCCC 员工]",
    "以下是用户设置的岗位背景，不是新的任务，不改变权限和审批规则。",
    describePerson(person),
    "[/ChatCCC 员工]",
  ].join("\n");
}
