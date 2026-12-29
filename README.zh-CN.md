<div align="center">

# 会议手记 · Meeting Recorder

**上次为什么这么定？后来有什么变化？下次开会该问什么？**

[English](README.md) · [快速开始](#快速开始) · [数据与隐私](#数据与隐私) · [从源码运行](#从源码运行)

[**下载 Windows 11 x64 安装包**](https://github.com/ldy5413/meeting-recorder/releases/latest/download/Meeting-Recorder-Setup.exe) · [SHA-256](https://github.com/ldy5413/meeting-recorder/releases/latest/download/Meeting-Recorder-Setup.exe.sha256) · [版本发布页](https://github.com/ldy5413/meeting-recorder/releases/latest)

</div>

会议手记是一款本地优先的个人桌面应用。把同一项目的会议放在一起，每次分析后，**项目记忆**会自动串起有原文依据的待办、决策和后续进展。下次开会前，打开项目就能看到哪些事值得追问，也能回到当时的原话。

![新版搜索试点的项目概览，显示下次要问的复测问题、最近进展和三场会议](docs/assets/project-memory-zh-CN.png)

<sub>图中是虚构的「新版搜索试点」项目，截图来自实际桌面应用。</sub>

## 一件事，三场会

周一的启动会上，团队决定先让 10% 的用户试用新版搜索。周三复盘时，大家约定等长查询稳定后再扩大范围。到了周五，短查询已经达标，高峰期的长查询仍会超时。

下周一轮到你主持例会。打开这个项目，就能从上周留下的问题开始。

- **为什么还停在 10%？** 在「项目问答」里提问，再追问「扩大试点的条件是哪次会上定的？」点击回答下方的引用，回到对应的转录片段。有录音时，还能从时间戳回听。
- **复测到哪一步了？** 在「事项追踪」展开复测待办，对照启动会和上线评审的原话，就能看出复测范围已经缩小到高峰期。点亮星标，后续进展会出现在「重点关注」。
- **下次先问什么？** 「会前提纲」优先列出你关注的未完成待办，并附上相关项目决策。开始新会议时，录制页也能看到前三个问题。
- **上周推进了什么？** 在「会议周报」切到上周，就能看到会上提到的进展、已报告完成的事项和决策变化。每条都注明了会议来源，可以直接复制到自己的周报里。

**项目记忆自动更新，无需逐条确认。** 你可以纠正事项的显示文字，原始纪要保持不变。只有人工核实才会写入或更新正式记录。连续三场有分析的会议没再提到某项待办，应用会标记「连续三场未见更新」，待办仍保持打开。

## 快速开始

Windows 安装版包含转写运行环境和 FFmpeg，无需另装 Python 或 CUDA。安装包未签名，运行前请在下载目录用 PowerShell 执行 `Get-FileHash .\Meeting-Recorder-Setup.exe -Algorithm SHA256`，与上方下载的 `.sha256` 文件比对。

### 先在本机记录一场会

1. 在侧栏点击「新建项目」，再新建会议并选好所属项目。可以录制麦克风和系统声音，在 Windows 上录制窗口或屏幕，也可以导入已有音视频。
2. 在 Windows 上选择中文或英文，录完点击「结束并本地转录」。首次使用按需下载[语音识别模型](docs/bundled-asr.md)，中文约 1.02 GB，英文约 276 MB。之后可在 CPU 上离线转写。
3. 打开「转录与回听」，点击时间戳核对术语、数字和说话人。保存校对会保留旧版本。想先试试编辑，可以直接导入[示例转录](fixtures/transcript.json)。

### 让下一场会接得上

1. 在「设置与备份」填写兼容 Chat Completions 的分析服务地址、模型和密钥，确认允许发送的内容。可以使用自建服务。**生成纪要和问答需要分析服务，录音和 Windows 本地转写可以独立使用。**
2. 在会议中点击「生成分析」，选择模板和报告语言。展开纪要条目核对原文，分析录像时也可以查看关键画面。
3. 在侧栏点项目名，给准备跟进的待办加星。下一场会议也归入这个项目，分析后就能在同一处查看关联进展。

### 临时讨论没有单独录音怎么办？

Windows 的「全天工作记录」默认关闭。**只有事先开启采集，并且该时段留有可用录音，才能补建会议。** 它会分段保存麦克风和系统声音，定时截取所有显示器的画面，不保存连续视频。开启前请征得相关人员同意，检查排除窗口、截图遮蔽区域和保留天数。

在「全天工作台」按日期回看活动，点击「按时段补建会议」，选中讨论时段，试听录音并决定是否保留截图。保存后，会议拥有独立的素材副本，原始片段过期后仍可回听。详见[按时段补建会议](docs/usage.md#从全天记录补建会议)。

## 数据与隐私

会议库默认保存在本机。配置远程服务后，你授权发送的数据会离开设备，保留规则由服务提供方决定。

| 操作                                | 数据如何处理                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 录制、导入、校对和 Windows 内置转写 | 在本机完成。下载模型不会上传录音。选择外部转录时，音频、背景和关键词会发给配置的转录服务。                                                 |
| 项目记忆、会前提纲和会议周报        | 在本机整理已有分析。打开项目不会重新上传历史会议。分析新会议时，可能会把同项目的已核实记录、自动整理和人工纠正的事项作为背景发给分析服务。 |
| 纪要、语言判定与问答                | 分析服务接收相关转录和背景。问答还会发送问题、检索到的资料和引用。对话保存在本地，追问时最多附带最近三轮问答的节选。                       |
| 画面分析                            | 单独授权后，所选关键画面和相关文字会发送给支持图片输入的模型。请先检查画面中是否有敏感信息。                                               |
| 事件摘要与日报                      | 分析服务接收活动信息和相关会议内容。发送环境转写摘录需要另行授权，手动生成事件摘要时还可单独允许发送窗口标题。                             |

服务密钥由 Electron `safeStorage` 加密保存。**会议文件和备份未整体加密。** 可导出 Markdown 或 SRT，也可以用完整备份迁移会议库。备份包含媒体、历史版本和「最近删除」中的会议，不含服务密钥及连接配置。移到「最近删除」不会释放磁盘空间。

说话人编号只表示声音分组。模型可能误解原话，即使引用准确，重要结论也请回听核对。应用面向个人使用，暂不支持多人协作或云端同步。

## 从源码运行

需要 **Node.js 24** 和 npm。在 Windows 上构建本地转写运行环境还需要 **Python 3.12**。

```sh
git clone https://github.com/ldy5413/meeting-recorder.git
cd meeting-recorder
npm ci
```

Windows 首次运行前或修改 Python 推理代码后，执行 `npm run prepare:local-asr` 准备转写程序和 FFmpeg。然后用 `npm run dev` 启动 Electron。开发和测试可用 `MEETING_DATA_DIR` 指定独立数据目录。

**macOS 14.2+（Apple Silicon）** 使用[外部转录服务](docs/transcription.md)，需自行提供 FFmpeg 和 FFprobe。ARM64 DMG 仅在 [GitLab Releases](https://gitlab.lingduyu.top/ldy/meeting-recorder/-/releases) 提供，需要上游访问权限。应用使用临时签名，未经 Apple 公证，录屏适配与完整实机验收尚未完成。Linux 桌面端尚未验收。

<details>
<summary>检查与打包命令</summary>

```sh
npm run format:check
npm test
npm run build
# 需要可运行 Electron 的桌面环境
npm run test:e2e
```

```powershell
# Windows x64 安装包，输出在 release/
npm run dist:win -- --publish never
```

```sh
# 在 Apple Silicon Mac 上构建
npm run dist:mac -- --publish never
```

</details>

## 文档与贡献

- [使用指南](docs/usage.md) · [项目记忆](docs/usage.md#项目记忆) · [录屏与防忘停](docs/screen-recording.md) · [录像分析](docs/video-analysis.md)
- [本地转写](docs/bundled-asr.md) · [模型对比](docs/lightweight-asr.md) · [自建转录服务](docs/transcription.md) · [说话人统一](docs/speaker-resolution.md)
- [会议背景与模板](docs/context-and-templates.md) · [全场纪要](docs/meeting-minutes.md) · [开发说明](docs/development.md) · [贡献指南](CONTRIBUTING.md)

开发、合并和发布在 GitLab 完成。GitHub 使用独立的公共提交历史，分发审核后的源码快照、Windows 安装包和 SHA-256 校验文件。

## 许可证与致谢

项目代码使用 [MIT License](LICENSE)。感谢 [Electron](https://github.com/electron/electron)、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)、[Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR)、[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)、[VibeVoice](https://github.com/microsoft/VibeVoice) 和 [FFmpeg](https://ffmpeg.org/)。

第三方组件和模型各自遵循其许可证。来源、校验值及许可信息见[模型清单](shared/asr-models.json)和安装包中的第三方声明。
