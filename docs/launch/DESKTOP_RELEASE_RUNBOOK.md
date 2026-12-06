# 桌面版发布操作手册（维护者）

本文件是操作说明。2026-09-30 维护者已授权完成公开 RC 收尾与发布，并接受未签名 RC；按 [Release Gate](../testing/RELEASE_GATE.md)验证最终候选后发布 Pre-release，不按稳定版宣传，不改变全仓库 latest。

## 1. 源码范围：先审查，后精确提交

1. 核对 `git status --short`、`git diff --stat` 和每个新增文件。产品修复、所需源码/测试、发布文档可进入审查；用户文章、Key、数据库、业务报告、临时脚本及安装包不入源码。
2. 对这次 rc.54–57，特别核对 `conversation-intent.ts`、`fact-search.ts`、桌面与 UI 的 `search-settings.ts` 和相关测试是否都纳入，不能只提交引用它们的文件。
3. 精确 `git add -- <逐个已审查路径>`，再看 `git diff --cached --stat` 和 `git diff --cached --check`。不要 `git add .`。
4. 提交前审查新增历史教程与测试脚本是否包含个人路径、私人内容、内网地址或凭据。自动模式扫描只是辅助，不能代替人工审查；已有 Git 历史也需考虑。
5. 提交到已确认的工作分支，通过 PR 合并到 main；不要绕过分支保护、强推或移动旧 Tag。

## 2. 文档与版本

- 桌面版本来自 `apps/desktop/package.json`，按桌面版本生成安装包；对应包身份测试同步更新。
- 根 `package.json` / Skill 版本不跟着桌面 RC 任意改动。
- 桌面 Tag 使用 `desktop-v` 加桌面版本，例如 **命名示例** `desktop-v1.0.0-rc.58`，不是已存在的下载地址。
- README 和快速开始使用固定的 GitHub Releases 入口。每版安装包和校验文件放在对应 Release 的附件中。
- 保留历史 Skill 和旧 Tauri Release；新桌面不使用含混的仓库 `latest` 链接，除非已明确全仓库 latest 策略。

## 3. 自动与人工验收

`.github/workflows/packaging.yml` 在 PR 上运行五项必需检查。Windows 桌面任务打包一次，用同一份未签名 EXE 验证新装、自动启动、卸载和从上一公开桌面版升级，归档安装包、校验和及测试回执 7 天。上一版安装包按公开 Release 的校验值验证后再试装。

合并后在 Actions 从 `main` 运行 **Publish tested Desktop RC**，输入已合并 PR 的编号。默认关闭 `publish`，用于只读演练。工作流核对 PR、必需检查、合并前后的源码文件树以及安装包与测试回执的 SHA-256。演练通过后，在获授权发布时启用 `publish`，由工作流复用该安装包、发布到对应的 GitHub Pre-release，再免登录下载核对 SHA-256。

业务变更仍按 [Release Gate](../testing/RELEASE_GATE.md) 验收真实交互。产物过期、源码文件树不一致或正式签名时，用 **Desktop RC candidate** 在确认的 `main` SHA 重建并验证后发布。签名工作流和本地交付见下文。

**不要在日常安装环境执行 `test_desktop_installer.ps1` 或升级测试。** 这些脚本会安装/卸载，应在干净 Windows VM/Runner 使用；拒绝检测到真实安装是保护，不要移除保护来强行测试。

GPU 故障路径对照需分别记录 executable 与 userData 的位置。只把用户数据放到 TEMP，不代表程序从 TEMP 启动。同一份 app.asar 和 exe 校验一致后，再对照 OneDrive 路径与本地短路径，避免误判为模型故障。

进程诊断位于当前 userData 的 `logs/process-events.jsonl`（普通运行通常为 `%APPDATA%\Writing Agent\logs`）。`child-process-gone` 和 `render-process-gone` 在启动前注册；日志只保留时间、版本、事件名及白名单 `type/reason/exitCode`，不包含 URL、正文、服务名称或异常原文。GPU 事件记录供定位；主界面异常停止时显示本地错误提示与日志位置，随后按正常退出流程关闭宿主，用户可重新打开程序。`clean-exit`、`killed` 和程序退出中的事件不弹故障提示。日志目录不可写时仍显示主界面错误提示，并将安全事件字段写至 stderr。

**现有 smoke 结果不能验收正常 GPU 路径。** `WRITING_AGENT_DESKTOP_SMOKE` 会禁用硬件加速与 GPU；历史 OneDrive 与本地短路径两次对照都使用 smoke，即使一者记录 `GPU exitCode=-2147483645`、另一者通过，也只能作为待定位证据。后续经授权的正常 GPU 对照应使用各自独立的 `WRITING_AGENT_DESKTOP_TEST` ID（可见窗口、独立 TEMP 数据、保留 GPU），记录环境变量、exe/app.asar 哈希、路径、同一时间窗的进程日志和界面结果；只运行单元测试或打包通过不能宣称已经完成 GPU/安装验收。

## 4. 候选产物无法复用或需要签名时重建

优先使用干净 CI checkout。记录 commit SHA、版本、运行链接和测试结果，不从带未审查改动的日常工作区直接公开产物。

```powershell
git rev-parse HEAD
git status --porcelain
npm ci
npm run desktop:package
```

`git status --porcelain` 应为空；后续生成物处于忽略范围。构建与测试版本必须一致。如果最终 SHA/版本改变，重新构建并重新核对受影响测试。

Windows 应用内安装需要可信的 Authenticode 签名。SignPath 的 CI 令牌保存在仓库 Actions Secret `SIGNPATH_API_TOKEN`，组织 ID 保存在 Actions Variable `SIGNPATH_ORGANIZATION_ID`。在 SignPath 的 `writing-agent` 项目关联 GitHub.com，并将[安装包 XML](../../.github/signpath/windows-installer.xml)保存为默认 Artifact Configuration。若使用具名配置，把它的 slug 填入 Actions Variable `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`。[SignPath 的 GitHub 集成说明](https://docs.signpath.io/trusted-build-systems/github)

- 从受保护的 `main` 手动运行 **Desktop RC candidate**，选择 `test-signing`。GitHub 将本次构建的一个安装器打成 ZIP。SignPath 返回后，临时 Windows runner 验证测试签名，记录证书指纹并试装。测试结果在 Actions 的 `writing-agent-windows-x64-test-signing` 中，仅用于配置复核。
- Foundation 签发正式证书后，从 SignPath 导出的生产证书独立核对 DER SHA-256，将该值填入 `DESKTOP_UPDATE_SIGNER_SHA256`。用下一个 RC 选择 `release-signing`。构建将指纹写入 App，正常的 Windows 信任验证及签名者指纹均须通过。工作流使用签名后的安装器重新生成 blockmap、`latest.yml` 和校验文件。公开发布使用 `writing-agent-windows-x64-release-signing` 中同次构建的资产。
- 首次从旧的未签名版本升级时，先手动安装第一个绑定正式证书的 RC。保持 App 开启，在相同证书的下一 RC 发布后点一次「立即更新」，验证自动重开、原稿和未发送草稿。以后更换所绑定的证书同样需要引导安装一次。

既有的本地证书构建可在 `candidate` 模式下通过 `DESKTOP_WIN_CSC_LINK`、`DESKTOP_WIN_CSC_KEY_PASSWORD` 提供签名凭据。本地变量为 `WRITING_AGENT_UPDATE_SIGNER_SHA256`、`WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`。

## 5. 只整理本版本资产与校验值

用户指定本地交付目录为仓库的 `output/desktop` **根目录**。每次生成或从 CI 下载的最新安装包，都必须在该目录直接提供 `Writing-Agent-Setup-<version>-x64.exe`；不能仅放在 `rc*-build`、`release-*` 等子目录后让用户另找。隔离构建与历史验证证据可以保留在子目录，但交付前须将最终安装包复制到根目录并核对 SHA-256。若根目录已有同名文件，先核对来源与哈希，保留旧测试包证据后再更新，不混用测试包与公开构建的校验值。

校验脚本只收录当前桌面版本，不把历代安装包汇总上传到本次 Release。

以下 PowerShell 示例仅整理当前桌面版本，使用全新子目录，不删除旧安装包：

```powershell
$releaseVersion = (Get-Content -Raw apps/desktop/package.json | ConvertFrom-Json).version
$releaseFile = "Writing-Agent-Setup-$releaseVersion-x64.exe"
$releaseDirectory = Join-Path 'output/desktop' "release-$releaseVersion"
if (Test-Path -LiteralPath $releaseDirectory) { throw '发布目录已存在，请先人工核对，不覆盖旧资产' }
New-Item -ItemType Directory -Path $releaseDirectory | Out-Null
Copy-Item -LiteralPath (Join-Path 'output/desktop' $releaseFile) -Destination $releaseDirectory
Copy-Item -LiteralPath (Join-Path 'output/desktop' "$releaseFile.blockmap") -Destination $releaseDirectory
$releaseAsset = Join-Path $releaseDirectory $releaseFile
$signature = Get-AuthenticodeSignature -LiteralPath $releaseAsset
if ($signature.Status -eq 'Valid') {
    Copy-Item -LiteralPath 'output/desktop/latest.yml' -Destination $releaseDirectory
    Copy-Item -LiteralPath 'output/desktop/SHA256SUMS.txt' -Destination $releaseDirectory
} else {
    Get-Content -LiteralPath 'output/desktop/SHA256SUMS.txt' |
        Where-Object { $_ -notmatch '  latest\.yml$' } |
        Set-Content -LiteralPath (Join-Path $releaseDirectory 'SHA256SUMS.txt') -Encoding utf8
}
```

更新清单和校验文件必须匹配最终签名的安装器。使用 SignPath 时，以签名返回后重新生成的资产为准。历史未签名包只发布安装器、blockmap 和这两项的校验值，GitHub 提示仍可发现它并引导手动下载。打包后替换任何文件都需要重新生成并校验同一组资产。

检查候选包不含 Key、用户库、私人稿件、绝对开发路径、源码映射和无关运行时。保留 LICENSE、THIRD_PARTY_NOTICES 和构建清单。安装包未签名时，维护者需明确接受公开风险，并在 Release 说明，不要求用户关闭安全防护。

## 6. 重建后手动发布

得到明确的远端操作授权后：

1. 从最终验收 commit 创建不可随意移动的桌面 Tag。
2. GitHub → Releases → Draft a new release，选择对应 Tag，标题标注“Writing Agent 桌面版 + 版本 + Windows x64”。
3. 根据 [Release 草稿](DESKTOP_RELEASE_DRAFT.md)填写内容；发布正文中的文档链接改为锁定 Tag 下的 GitHub 完整链接，不把仓库相对路径原样粘到 Release。公开测试版勾选 Pre-release，不设置为仓库 latest。
4. 上传本版本 `.exe`、`.exe.blockmap` 与 `SHA256SUMS.txt`。支持应用内安装的版本同时上传同一次签名构建生成的 `latest.yml`。核对文件名、大小、签名和哈希，再公开 Release。
5. 草稿状态下完成维护者签收。批准后 Publish release，再以未登录视角核对资产可访问，重新下载验证哈希。
6. 核对公开预发布版出现在 GitHub Releases 列表，README 和快速开始从固定入口进入同一个列表。

固定链接格式为 `https://github.com/dongbeixiaohuo/writing-agent/releases/tag/<实际桌面Tag>`，资产直链为 `/releases/download/<实际桌面Tag>/<实际文件名>`。尖括号内容必须替换为已存在的发布值，不把模板贴到首页充当下载按钮。

## 7. 发布后与回退

- App 启动和运行期间会检查公开的 `desktop-v*` Windows x64 发行版。签名校验通过才允许应用内安装。首次引入更新功能时，现有客户端通过 GitHub 下载页手动升级一次。
- 用含更新功能的旧版保持 App 打开，发布更高版本后验收自动提示、点击下载、等待写作和保存结束、安装并重开。打开旧稿并确认未发送草稿仍在。
- Issue 模板/反馈要求版本、系统、协议、步骤、脱敏运行记录，不收集 Key 或完整私人数据库。
- 出现严重问题，先标明问题版本和受影响范围，按需要下架问题附件；保留历史说明，修复用新版本，不替换成同名不同哈希资产而不告知。
- 不强推 main、不移动已发布 Tag。程序降级前核对数据库兼容，必要时恢复旧版备份，不能承诺任何新库都能被旧程序打开。

规则依据：[GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)、[Release 链接](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)。
