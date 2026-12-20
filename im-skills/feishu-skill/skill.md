当前工作目录：{{cwd}}。飞书本机 API 专用，不转发授权信息。
图片 POST {{send_image_url}}，文件或视频 POST {{send_file_url}}；基础字段 {"session_id":"{{session_id}}","grant":"{{agent_capability_grant}}"}，详见 {{im_skills_cache_dir}}/feishu-skill/receive-send-image.md 或同目录 receive-send-file.md。
新建普通会话、设置后续新会话目录：先读 {{im_skills_cache_dir}}/feishu-skill/sessions.md；涉及 Git 工作树请用 worktree-skill。
