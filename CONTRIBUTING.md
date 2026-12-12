# 给 Writing Agent 提建议或改代码

写作体验的问题，给一个例子最有用。比如原来想写什么，助手把哪一句改偏了，你更喜欢怎样写。欢迎到 [Issues](https://github.com/dongbeixiaohuo/writing-agent/issues) 留言。遇到故障时请补充应用版本、操作系统、复现步骤和脱敏截图。请勿附上密钥、完整数据库或未获授权的稿件。

只想用桌面版写文章，可以直接看[快速开始](docs/QUICKSTART_1_0.md)。

## 在本机打开示例界面

使用 Node.js 24.18.0 和 Python 3.11。在仓库根目录运行以下命令。示例界面使用模拟数据，不调用计费模型。

```sh
git clone https://github.com/dongbeixiaohuo/writing-agent.git
cd writing-agent
npm ci
npm run ui:dev:mock
```

本地开发请打开终端输出的地址。要跑桌面检查，再执行 `node node_modules/electron/install.js` 安装 Electron 运行文件。

## 从哪里下手

| 想改什么 | 主要目录 |
| --- | --- |
| 桌面启动、安装与更新 | [apps/desktop](apps/desktop/) |
| 界面、网页预览与客户端协议 | [apps/web](apps/web/) · [packages/ui](packages/ui/) · [packages/client-bridge](packages/client-bridge/) |
| 写作角色、阶段与交接 | [packages/writing-pack](packages/writing-pack/) · [packages/application](packages/application/) |
| 稿件、核查、模型调用和存储 | [packages/writing-core](packages/writing-core/) · [packages/runtime](packages/runtime/) · [packages/storage](packages/storage/) |
| 旧项目迁移 | [packages/legacy-migration](packages/legacy-migration/) · [迁移指南](docs/implementation/LEGACY_MIGRATION_GUIDE.md) |

旧项目迁移只读原库，不能把历史核查结果直接提升为新版通过。如果移植或修改上游代码，请同步更新 [来源清单](docs/architecture/upstream-sources.json)、[第三方声明](THIRD_PARTY_NOTICES.md)、来源哈希与相应测试。保留 Writing Agent 自己的品牌、更新、账号和安全边界。

### 修改 Claude Code 插件

只修改 [claude-runtime](claude-runtime/) 维护源，执行 `npm run sync:claude-runtime` 同步到 `.claude/` 和 `plugins/writing-agent/`，再执行 `npm run check:claude-runtime`。涉及安装和分发时按打包工作流验证插件。使用方法和工作区说明见[独立指南](docs/CLAUDE_CODE_GUIDE.md)。

## 准备一个 PR

1. 从当前主线建立自己的工作分支。修缺陷时，先找到可以复现它的最小例子。
2. 让改动集中在一个问题上。改写作行为时，附上同一输入的前后对照，说明哪些结果已用真实模型验证，哪些只做了离线测试。
3. 按[测试指南](tests/README.md)选择检查。涉及桌面流程时通常会用到 `npm run check:runtime`、`npm run check:ui` 和 `npm run check:desktop`。改过文档或截图再运行 `npm run check:docs`。
4. 用 `git add -- <路径>` 逐项加入文件，查看 `git diff --cached --stat` 和 `git diff --cached --check`。本地试稿、临时回放、安装包和单次验收报告放到 `output/`，别把它们带进 PR。
5. 用简短的提交说明写清改了什么、为什么改，推荐 [Conventional Commits](https://www.conventionalcommits.org/)。提交 PR 时列出验证步骤、结果和未覆盖的场景。

安装、升级和卸载测试请在隔离环境中运行。真实模型调用需要可用配置和对应授权。普通 CI 不使用私人密钥。维护者发布流程见[桌面发布手册](docs/launch/DESKTOP_RELEASE_RUNBOOK.md)。

提交代码即表示同意按本项目的 [MIT 许可证](LICENSE) 发布贡献。
