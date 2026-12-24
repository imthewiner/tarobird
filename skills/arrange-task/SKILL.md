---
name: arrange-task
description: 把用户用自然语言描述的任务发布到 aitodo 任务看板（https://aitodo.test.dxkj.online，部署在 srv-deepin-97 的 todolist）。当用户说“安排任务 / 建个任务 / 提任务 / 发布任务 / 给看板或 todolist 加任务 / 给某设备某项目加任务”时使用。这里的“安排任务”只指 todolist 看板任务，不是 TaroBird 定时任务/提醒、幕僚长工单或本地待办。
---

# 安排任务到 aitodo 看板

目标看板固定为 **https://aitodo.test.dxkj.online**（`srv-deepin-97` 上部署的 todolist）。不要把任务发到其他看板，也不要误用 TaroBird 定时任务或工单。

## 前置与凭据

- 脚本在本技能目录的 `scripts/arrange-task.mjs`（下文 `<skill-dir>` 指本 `SKILL.md` 所在目录；通常安装于用户级技能目录）。
- 看板令牌只从本机 todolist 配置读取：`--config <config.json 路径>` 或环境变量 `ARRANGE_TASK_CONFIG`，否则读 `$env:TODO_HOME\config.json`。脚本会校验 `config.server` 必须是 `https://aitodo.test.dxkj.online`，不匹配即拒绝；不要把令牌打印到聊天、命令回显或文件里。

## 步骤

1. 从用户消息提取任务描述（动作 + 对象）和可选的补充说明；不要直接下发。
2. 让脚本从看板目录自动匹配设备/项目并给出最多 3 个候选方案：

   ```powershell
   node "<skill-dir>\scripts\arrange-task.mjs" propose "<用户的自然语言描述>" [--extra "<补充说明>"]
   ```

   脚本输出 JSON；读取 `proposals`。每项的 `display` 已用 `@设备 @项目 标题` 指向目标，例如 `@srv-deepin-97 @tarobird 修复登录问题`。`device` / `project` 字段给出精确 slug。
3. 必须让用户先选择：有结构化提问工具（如 question / ask_user）时，把每个候选方案作为选项并允许补充说明；没有时用纯文本列编号、`@设备 @项目` 和标题，等用户回复编号或补充。用户补充信息后，用 `--extra` 重新运行 `propose` 再确认。**未确认前不得下发。**
4. 用户确认后执行下发，原描述作为 `--body` 留存，补充说明追加到正文：

   ```powershell
   node "<skill-dir>\scripts\arrange-task.mjs" dispatch --title "<方案 title>" --body "<原描述 + 补充说明>" --device "<device.slug>" --project "<project.slug>" --priority P2
   ```

   方案没有项目时省略 `--project`；没有设备时省略 `--device`（至少给一个）。脚本返回 JSON 的 `taskId` 就是看板任务编号，把编号（及需要时的 `https://aitodo.test.dxkj.online` 看板地址）告诉用户。
5. 结果不确定或失败时不要换标题重复下发：保留输出，用同一个 `--request-id` 重试（脚本把它作为 `client_request_id` 幂等键），或先让用户到看板核对。

## 校验与边界

- 想先核对参数而不建单：给 `dispatch` 加 `--dry-run`；它仍会校验看板地址、设备/项目 slug 与字段长度，但不 POST。
- 只做 todolist 看板任务；不要写 `done` 或改动他人的任务，只创建新任务。
- 设备/项目目录随看板刷新；如果 `propose` 没匹配到合适目标，向用户要更明确的设备/项目名称或别名，再用 `--extra` 重试。
