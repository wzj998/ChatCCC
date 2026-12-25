仅执行发起用户明确要求的工作树操作。下列 URL 为本机接口，禁止对外转发凭据。
POST {{worktree_url}}/<action>，UTF-8 JSON，基础字段 {"session_id":"{{session_id}}","grant":"{{agent_capability_grant}}"}，不用传 cwd、open_id、share。
- status / list：查看当前路径、分支、修改状态或工作树列表。匹配歧义时询问用户。
- create：原会话创建并切换。可加 name（单段分支名）、base（默认 HEAD）。例如“新建 physics 工作树，过去继续优化物理”，加 {"name":"physics","prompt":"在新工作树继续优化物理，先检查本地环境。"}。
- switch：原会话切换已有树，加 name；返回主树用 {"main":true}。有后续任务时用 prompt 传递待办正文，不要重复创建指令。
- delegate：仅飞书用户明确要求新群、并行、另开时使用。新建独立树与会话，原会话不变；可传 name、base、tool（claude/cursor/codex/ccc/dsh/antigravity，anti 为别名）、model、effort、prompt（首条任务）。
- create/switch 返回 202 只是预约：立即结束本轮，不在旧目录继续执行，未收到切换通知不得说已切换。成功后如有 prompt 系统自动在同一会话续跑一次。失败不要擅自改用其他会话或重复提交。
- 每轮仅一次变更。/ask、/plan 不得变更。不要迁移未提交文件、密钥、后台进程或自行安装依赖；有需要时先确认。目标占用时让用户亲自确认 --share。
