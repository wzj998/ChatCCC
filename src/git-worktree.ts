import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", ...args], {
      cwd, windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.replace(/\r?\n$/, "");
  } catch (err) {
    const why = (err as { stderr?: string }).stderr?.trim().slice(0, 500);
    throw new Error(why || "Git 工作树操作失败或超时，请用 /wt list 核查。");
  }
}

export interface Tree { path: string; branch: string; head: string; stale: boolean }
export interface Location { cwd: string; main: string }

export function samePath(a: string, b: string): boolean {
  return process.platform === "win32"
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);
}

export async function inspectRepo(cwd: string) {
  const root = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
  const raw = await git(root, "worktree", "list", "--porcelain", "-z");
  const trees: Tree[] = [];
  for (const block of raw.split("\0\0").filter(Boolean)) {
    const fields = block.split("\0");
    const get = (name: string) => fields.find(f => f.startsWith(name + " "))?.slice(name.length + 1) ?? "";
    if (!get("worktree") || fields.includes("bare")) throw new Error("不支持裸仓库。");
    trees.push({
      path: resolve(get("worktree")), branch: get("branch").replace(/^refs\/heads\//, ""),
      head: get("HEAD"), stale: fields.some(f => f.startsWith("prunable")),
    });
  }
  const current = trees.find(t => samePath(t.path, root));
  if (!current || !trees[0]) throw new Error("当前目录不属于可识别的工作树。");
  return { root, current, main: trees[0].path, trees };
}

type Repo = Awaited<ReturnType<typeof inspectRepo>>;

export function selectTree(repo: Repo, query: string): Tree {
  const key = query.trim().toLowerCase();
  if (!key) throw new Error("请指定工作树名。");
  const aliases = (t: Tree) => [t.branch, basename(t.path), t.path].map(x => x.toLowerCase());
  const exact = repo.trees.filter(t => aliases(t).includes(key));
  const matches = exact.length ? exact : repo.trees.filter(t => aliases(t).slice(0, 2).some(x => x.includes(key)));
  if (!matches.length) throw new Error("未找到工作树，请用 /wt list 核对。");
  if (matches.length > 1) throw new Error("匹配多个工作树，请用 /wt list 核对并指定完整路径。");
  if (matches[0].stale) throw new Error("工作树已失效。");
  return matches[0];
}

export async function checkLocation(loc: Location) {
  const repo = await inspectRepo(loc.cwd);
  if (!samePath(loc.main, repo.main) || !samePath(loc.cwd, repo.root)) {
    throw new Error("工作树归属已变化，已停止，未回退到其他目录。");
  }
}

export async function isDirty(root: string) {
  return (await git(root, "status", "--porcelain", "-unormal")).length > 0;
}

export async function createTree(repo: Repo, name?: string, base = "HEAD"): Promise<Tree> {
  const branch = name || "wt-" + randomUUID().slice(0, 10);
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}._-]{0,63}$/u.test(branch) ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(branch) || branch.endsWith(".")) {
    throw new Error("工作树名限 1–64 位文字、数字、点、下划线或短横线，不含路径。");
  }
  await git(repo.root, "check-ref-format", "refs/heads/" + branch);
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,200}$/u.test(base)) throw new Error("无效的起始版本。");
  const commit = await git(repo.root, "rev-parse", "--verify", "--end-of-options", base + "^{commit}");
  const parent = join(dirname(repo.main), basename(repo.main) + "-worktrees");
  await mkdir(parent, { recursive: true });
  if (!samePath(await realpath(parent), parent)) throw new Error("工作树父目录不可为链接。");
  const dest = join(parent, branch);
  const existing = await lstat(dest).catch(err => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (existing || repo.trees.some(t => samePath(t.path, dest))) throw new Error("目标目录已存在，请用 /wt use。");
  await git(repo.root, "worktree", "add", "-b", branch, "--", dest, commit);
  const result = await inspectRepo(dest);
  if (!samePath(result.main, repo.main) || !samePath(result.root, dest) ||
      result.current.head !== commit || result.current.branch !== branch) throw new Error("新工作树校验失败，请检查 /wt list。");
  return result.current;
}
