# Writing Agent 文档

[下载 Windows 桌面版](https://github.com/dongbeixiaohuo/writing-agent/releases) · [写第一篇文章](QUICKSTART_1_0.md) · [回到首页](../README.md)

## 用桌面版写稿

| 我想做什么 | 去哪里看 |
| --- | --- |
| 安装、升级、确认已有稿子还在 | [下载与升级](QUICKSTART_1_0.md#1-下载安装与升级) |
| 接入自己的模型，控制联网搜索 | [模型设置](QUICKSTART_1_0.md#2-配置模型) · [搜索设置](QUICKSTART_1_0.md#3-选择是否联网核查) |
| 选题、存自己的风格、换一组读者 | [从想法到成稿](QUICKSTART_1_0.md#4-写第一篇文章) |
| 改过稿子，想重新核查或导出 | [核查和导出](QUICKSTART_1_0.md#5-核查状态和导出) |
| 换电脑、做备份，或遇到连接问题 | [数据和隐私](QUICKSTART_1_0.md#6-数据和隐私) · [常见问题](QUICKSTART_1_0.md#7-遇到问题) |
| 从旧格式项目迁移 | [迁移前检查、预览和回退](implementation/LEGACY_MIGRATION_GUIDE.md) |

## 参与开发

- 先看[贡献指南](../CONTRIBUTING.md)和[测试入口](../tests/README.md)。写作角色如何交接，见[写作流程](../packages/writing-pack/STAGE_MAPPING.md)和[读者试读](implementation/READER_SIMULATION.md)。
- 在本机试跑一遍流程，见[命令行示例](../apps/cli/examples/README.md)。对照不同版本的成稿，见[写作质量盲评](../tests/evaluations/README.md)。
- [运行时](architecture/RUNTIME_CONTRACTS.md)、[稿件修订](architecture/REVISION_CONTRACT.md)、[事实核查](architecture/FACT_CHECK_CONTRACT.md)、[导出](architecture/EXPORT_CONTRACT.md)说明不同模块各自负责什么。
- 接入模型或修改界面时可查[供应商预设](implementation/PROVIDER_PRESETS.md)、[模型协议](architecture/MODEL_PROTOCOL_MATRIX.md)、[安全与诊断](architecture/SECURITY_AND_DIAGNOSTICS.md)、[客户端协议](architecture/CLIENT_BRIDGE_PROTOCOL.md)和[界面扩展](implementation/UI_EXTENSION_GUIDE.md)。
- [需求与验收编号](prd/WRITING_AGENT_1_0_PRD.md)、[架构决策](architecture/adr/)和[上游来源记录](architecture/upstream-sources.json)供核对设计依据。历次决策与验收记录按各自标注的日期和版本阅读。
- 发布前看[人工试用清单](testing/FINAL_USER_UAT_CHECKLIST.md)、[发布检查](testing/RELEASE_GATE.md)和[桌面发布手册](launch/DESKTOP_RELEASE_RUNBOOK.md)。

## 其他入口

[Claude Code 使用指南](CLAUDE_CODE_GUIDE.md) · [和桌面版的区别](DESKTOP_SKILL_COMPARISON.md) · [插件项目结构](PROJECT_STRUCTURE.md) · [工作流速查](WORKFLOW_QUICK_REFERENCE.md) · [工作流约定](WORKFLOW_CONTRACT.md)

历史版本的改动和安装包见 [Releases](https://github.com/dongbeixiaohuo/writing-agent/releases)。早期实施计划、单次测试记录和交接稿可在[整理前的文档目录](https://github.com/dongbeixiaohuo/writing-agent/tree/desktop-v1.0.0-rc.158/docs)按原路径查阅。
