# Claude Code Skill / 插件使用指南

如果你平常就在终端里用 Claude Code，可以把写作流程装成插件。想用桌面应用，请看[桌面快速开始](QUICKSTART_1_0.md)。两者的设置和稿件分开保存，具体见[能力对照](DESKTOP_SKILL_COMPARISON.md)。

## 环境

- 已安装并可使用的 Claude Code。
- Node.js 18.17+、Python 3.11+；若同时开发新桌面运行时，按仓库 CI 使用 Node.js 24.18.0。
- 可用的 Claude Code 模型访问配置；订阅或第三方 API 是否可用，以账户与服务商当前规则为准。
- 插件首次安装依赖需要联网访问 npm；不要把桌面“设置 → 模型”的配置当成 Claude Code 配置。

## 方式一：安装插件

在终端执行：

```sh
claude plugin marketplace add dongbeixiaohuo/writing-agent
claude plugin install writing-agent@writing-agent-marketplace
```

在你准备用来写作的目录启动 `claude`；若会话已打开，重启或执行 `/reload-plugins`。用自然语言提出写作需求，例如“想写一篇关于工作节奏的文章，先帮我讨论方向”。

插件通过工作区自举补充缺失的文章、风格和工作流目录，不覆盖已有同名内容。运行时与 Node 依赖在插件的数据目录准备，而不是要求你手工复制某一个 Skill 文件。

更新已有插件：

```sh
claude plugin marketplace update writing-agent-marketplace
claude plugin update writing-agent@writing-agent-marketplace
```

更新前备份工作区；已有工作流不会因“只补缺失文件”自动覆盖，跨版本升级事项须阅读对应 Release。不要把旧事实核查通过结果直接当作新版通过。

## 方式二：克隆源码使用

```sh
git clone https://github.com/dongbeixiaohuo/writing-agent.git
cd writing-agent
npm ci
claude
```

需在仓库根目录启动 Claude Code，才能使用项目级 `.claude/` 配置。这种方式适合查阅样本、修改工作流或参与开发；普通桌面用户无需克隆源码。

## 两个边界

1. `claude-runtime/` 是 Skill 运行时唯一源，`.claude/` 与 `plugins/writing-agent/` 是同步交付入口；贡献修改后执行 `npm run sync:claude-runtime` 和 `npm run check:claude-runtime`，只提交预期变更。
2. Claude Code 把项目保存在本地 `articles/`，桌面版使用 SQLite。两边的稿件分开保存。要把旧稿带进桌面版，请按[迁移指南](implementation/LEGACY_MIGRATION_GUIDE.md)操作。

想找一篇稿子的最新正文，先看[稿件目录说明](claude-code/workspace/README.md)。[案例库](claude-code/workspace/_case_library/README.md)和[选题库](claude-code/workspace/_topic_pool/README.md)也放在本地工作区，按需创建。

## 试写一篇

在稿件目录打开 Claude Code，先说一句具体的困惑。

> 为什么工作群里一句“明早再看”，能让所有人今晚就回“收到”？我想写给普通上班族看。先聊角度，等我选好再列提纲。

选定方向后，可以继续说「请从刷牙时看见群消息写起，少讲几句职场焦虑的道理」。接着写旧稿时说明项目和想改的地方。稿件目录里可以依次查看选题、素材、提纲、正文和审校结果。

## 看一篇稿子怎样写成

以《工资的一半，是你受的气折算的》为例，可以按顺序看[选题](claude-code/example/01_theme.md)、[提纲](claude-code/example/03_outline.md)、[初稿](claude-code/example/draft_v1.md)和[语言调整后](claude-code/example/draft_v1_humanized.md)的版本。需要查阅当时的素材、审稿意见和核查记录，可打开 [RC159 保留的完整示例](https://github.com/dongbeixiaohuo/writing-agent/tree/desktop-v1.0.0-rc.159/demo)。

遇到阶段或文件问题时，可以看[工作流速查](WORKFLOW_QUICK_REFERENCE.md)、[输入输出约定](WORKFLOW_CONTRACT.md)和[项目目录说明](PROJECT_STRUCTURE.md)。
