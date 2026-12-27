# 桌面版发布检查

这个页面用来核对每次发布前的工作。已发布版本、更新说明和校验文件见 [GitHub Releases](https://github.com/dongbeixiaohuo/writing-agent/releases)。本次执行结果以对应 PR、Actions 和发布记录为准。

## 每个 PR

[Packaging checks](../../.github/workflows/packaging.yml) 对应五个检查任务。

- Linux、Windows 分别运行基础和运行时回归。
- Linux、Windows 分别运行仓库及插件检查，包括文档、工作流、依赖和隔离安装。
- Windows 执行界面和桌面检查，只生成一份候选安装包，用它验证安装、成功后自动启动、卸载及从较早公开版本升级。升级测试先核对旧安装包校验值。

安装和升级仅在干净的隔离环境执行。归档 `writing-agent-pr-desktop-validation` 包含安装包、校验文件、构建信息和安装、升级回执，自上传起保留 1 天。针对写作和交互的变化还应走[人工试用清单](FINAL_USER_UAT_CHECKLIST.md)中涉及的场景。

## 确实要发新版时

1. 确认 PR 已合入 `main`，必需检查通过，变更、桌面版本及发布说明一致。
2. 在 [Publish tested Desktop RC](../../.github/workflows/desktop-publish.yml) 填入 PR 编号，关闭 `publish` 即可演练。核验源码树、安装与升级回执和包的 SHA-256。
3. 经授权再开启 `publish`。复用验过的同一个 EXE，核对公开附件的哈希与下载入口。若产物过期、源码不匹配或需要正式签名，按[发布手册](../launch/DESKTOP_RELEASE_RUNBOOK.md)重新构建和验证。
4. 不移动已发布的标签，不用不同字节替换同名安装包。出现严重问题，说明受影响版本，评估兼容性和备份后再回退。

## 稳定版评估

稳定版另需完成 12 例 × 三组真实生成与人工盲评、5 位独立用户上手实验、模型和协议兼容实测、完整桌面旅程及严重问题复核。记录实测分母和失败情况。稳定版号和 latest 策略单独确认。
