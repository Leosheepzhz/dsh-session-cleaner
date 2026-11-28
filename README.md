# dsh-session-cleaner

DeepSeek Harness (`DSH`) 会话彻底清理与侧栏幽灵行修复插件：支持在设置页批量管理「已归档会话」与「工作区现有会话」，也支持在侧栏右键菜单单条彻底删除（含强制停止运行中会话）。

## 功能特性

- **双分区会话管理（设置 → 会话清理）**：
  - **已归档会话（默认展开）**：按工作区分组展示，支持勾选批量删除或一键清空全部已归档；
  - **工作区现有会话（默认收起防误删）**：展开后可查看含未分组在内的全部工作区历史会话并按需清理。
- **侧栏右键 / `...` 快捷删除**：在侧栏任意会话菜单的「归档」下方新增红色「彻底删除会话」，带磨砂二次确认弹窗；删除后即时同步侧栏，零延迟移除。
- **运行中会话保护与强停**：批量删除默认跳过正在运行的会话；单条删除遇到运行中会话时，提供「强制结束对话并删除」二级确认，优雅中止后再清理。
- **幽灵行与孤立目录修复**：
  - 自动检测并清理「磁盘文件已删但侧栏仍残留」的幽灵引用与投影缓存（`session_projcache`），启动时也会自动清理孤儿投影缓存；
  - 检测并按需释放「侧栏与归档均已无引用但仍占磁盘空间」的孤立会话目录。
- **跨平台路径兼容**：完整支持 Windows 盘符路径及 macOS / Linux POSIX 路径，并结合工作区登记表无损还原含短横线的目录名。

## 安全与数据一致性

- **预检后删除**：物理删盘前先核验注册表可写性，多目录/双形态（裸 UUID 与 `session-` 前缀）去重全删，杜绝「半删留下幽灵行」。
- **路径穿越与软链防护**：所有 `sessionId` 严格校验，删除前执行目录边界与符号链接逃逸检查。
- **单次原子落盘**：批量删除收敛为单次 `workspaceRegistry.enqueueOperation` 与单次原子写入 `workspace.json`，保护磁盘数据完整。
- **本机回环 + Anti-CSRF**：全部 HTTP 接口限制本机回环，只读接口采用 `GET`，写路由强制 `POST` + `application/json` + 自定义插件头。

## 安装与启用

适用于 DeepSeek Harness `>=0.2.2-rc.2 <0.3.0-0`（Node.js `^22.19.0 || >=24.0.0`）。

```bash
# 桌面版（desktop profile）
dsh plugin --profile desktop add github:Leosheepzhz/dsh-session-cleaner

# Web 版（web profile，也可使用 npx -y @deepseek-ai/dsh）
dsh plugin --profile web add github:Leosheepzhz/dsh-session-cleaner
```

安装完成后重启 DeepSeek Harness，即可在「设置 → 会话清理」和侧栏右键菜单中使用。

## 斜杠命令、路由与环境变量

- `/session-cleaner`：支持 `list` / `delete <id>` / `delete-all`（仅清已归档）/ `orphans` / `orphans clean`。
- HTTP 路由（本机回环保护）：只读路由 `/session-cleaner/list`（支持 `GET`/`POST`）、`/session-cleaner/orphans`、`/session-cleaner/orphan-dirs`；写路由 `/session-cleaner/delete`、`/session-cleaner/delete-all`、`/session-cleaner/delete-selected`、`/session-cleaner/orphans/clean`、`/session-cleaner/orphan-dirs/clean`（强制 `POST` + `application/json` + `X-DSH-Plugin-Request: 1`）。
- 环境变量：`DSH_HOME` 指定数据根目录；`DSH_SESSION_CLEANER_DEBUG=1` 可按需开启只读调试接口 `/session-cleaner/introspect`（默认关闭返回 404）。

## 开发与测试

```bash
npm test
```

## License

[MIT](./LICENSE) © 2026 [Leosheepzhz](https://github.com/Leosheepzhz)
