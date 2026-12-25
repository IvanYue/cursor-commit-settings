# cursor-commit-settings

本扩展配合 Magpie 及其 Cursor 插件 [`magpie-agent-cursor-bridge`](https://github.com/932633145/magpie-agent-cursor-bridge) 使用，可在 macOS 与 Windows x64 的 Cursor 里编辑、备份和恢复 Git 提交模型与提示词。

## 使用

1. 在 Cursor 的扩展视图菜单选择「从 VSIX 安装」，选中扩展包。
2. 按 `Cmd+Shift+P`（macOS）或 `Ctrl+Shift+P`（Windows），执行「cursor-commit-settings：打开 Git 提交设置」。也可以点击「源代码管理」工具栏的提交设置图标。
3. 从桥接目录选择模型并点击「保存模型」。可以通过选项里的 Magpie 路由区分同名模型。
4. 编辑「提交提示词」，再点击「保存提示词」。清空后保存可使用桥接内置模板。
5. 回到「源代码管理」，点击 Cursor 原有的「生成提交信息」。

## 更新后恢复

首次打开时，扩展会备份已保存的提交模型、提示词和提示词语言。以后在面板保存模型或提示词时，扩展会同时更新该项备份。通过其他工具修改时，可以点「备份已保存设置」。

Cursor 或桥接更新后，如果提交设置被重置，打开面板点击「恢复上次设置」。扩展按 Magpie 路由查找当前模型 ID。路由暂时不可用时，仍可恢复提示词，并在面板选择当前可用的模型。

扩展将备份存放在用户目录下的 `.config/magpie-commit-settings/backups.db`。macOS 对应 `~/.config/magpie-commit-settings/backups.db`，Windows 对应 `%USERPROFILE%\.config\magpie-commit-settings\backups.db`。默认桥接数据库在 `.config/magpie-cursor-bridge/data/bridge.db`。如果桥接数据库在其他位置，可以在扩展的用户设置里填写 `magpieCommitSettings.databasePath`。每个数据库路径有独立的备份。

桥接使用轻量模式时，当前进程的设置保存在内存中。切回默认模式后即可使用面板保存到磁盘的设置。

## 运行要求

- macOS 或 Windows x64 上的 Cursor
- [Magpie](https://github.com/932633145/magpie-agent-cursor-bridge) 及其 Cursor 插件 `magpie-agent-cursor-bridge`
- 扩展优先使用 Cursor 内置 SQLite。缺少内置 SQLite 的旧版 macOS Cursor 会使用系统 `/usr/bin/sqlite3`

## 升级

项目名称已统一为 `cursor-commit-settings`。旧包 ID 为 `local-magpie.cursor-magpie-commit-settings`，新包 ID 为 `local-magpie.cursor-commit-settings`。安装新包前，请先在 Cursor 扩展视图卸载旧包。已有提交设置备份继续使用原目录。
