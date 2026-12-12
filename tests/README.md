# 怎样验证改动

在仓库根目录安装依赖，环境和启动方法见[贡献指南](../CONTRIBUTING.md)。改动涉及哪些地方，就从对应的检查开始。

| 改动范围 | 本地命令 | 主要覆盖 |
| --- | --- | --- |
| 首页、截图、指南 | `npm run check:docs` | 本地链接和图片、固定下载入口、产品需求及验收编号 |
| 写作流程 | `npm run check:runtime` | 材料、提纲、主笔、试读、修订、核查、会话恢复和迁移 |
| 界面与数据传递 | `npm run check:ui` | 组件、界面协议、分发内容及上游来源 |
| 桌面端 | `npm run check:desktop` | 桌面宿主、构建产物及检查更新 |
| 安装包复用 | `node --test tests/desktop-pr-release.test.mjs` | PR 产物绑定、完整性校验和发布条件 |
| 兼容性与仓库约定 | `npm run test:py` | Python 回归、历史格式、导出和插件同步 |

桌面检查用到 Electron 可执行文件。按[打包工作流](../.github/workflows/packaging.yml)，在 `npm ci` 后执行 `node node_modules/electron/install.js`。真实安装、升级和卸载仅在隔离的 Windows 环境执行。

## 测试放在哪里

- 模块行为就近放在 `packages/<模块>/test` 或 `apps/<应用>/test`。跨模块样例放在 [fixtures](fixtures/)。
- [旧格式样例](fixtures/legacy/README.md)用于验证迁移和核查兼容。请用合成数据，保留能触发问题的最小输入。
- [写作质量盲评](evaluations/README.md)提供固定简报和匿名对比工具，支持同一选题的两版或三版成稿。
- [ux](ux/) 放桌面交互检查和需要单独启动的验证工具。[ui-baseline](ui-baseline/) 保存界面一致性测试使用的场景、宿主和浏览器脚本。部分现场脚本会连接真实模型或使用已安装的应用，运行前先读脚本说明，不要批量执行整个目录。

## 提交前

只将能让别人复现问题的样例和检查加入 Git。个人稿件、数据库副本、会话回放和单次验收输出放在本地 `output/`。需要回看早期工具时，可以查阅[整理前的测试目录](https://github.com/dongbeixiaohuo/writing-agent/tree/desktop-v1.0.0-rc.158/tests)。

新增公开文档或截图时，把引用它的页面和文件一起加入 Git，再执行 `npm run check:docs`。这样可以发现只在自己电脑上能打开的链接。
