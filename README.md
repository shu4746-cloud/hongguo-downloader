<img src="src/gui/icon.svg" width="72" height="72" alt="红果下载器图标">

# 红果下载器

Windows 单文件免安装工具，支持按剧名搜索、批量选集、多档画质和下载队列。

**[下载最新版 EXE](https://github.com/shu4746-cloud/hongguo-downloader/releases/latest)** · [更新记录](CHANGELOG.md) · [问题反馈](https://github.com/shu4746-cloud/hongguo-downloader/issues)

普通用户下载 Release 中的 `hongguo-downloader.exe`，双击即可使用，不需要安装 Node.js 或开发工具。程序窗口名称仍为“红果下载器”。

当前版本：**2.0.2**。本次重点修复批量下载中的重复注册失败，增加失败详情和“重试失败”，并改善临时网络故障的恢复。

本项目是独立的非官方工具，与相关内容平台没有隶属关系。请仅处理你有权下载和保存的内容。

## 功能

- 按剧名或关键词搜索，查看剧集详情和集数。
- 单击选集、拖动连续选集、全选、清空和“追更”选择。
- 支持 1080p、720p、540p、480p、360p；实际可用画质以片源为准。
- 1–4 个并发下载，实时显示任务状态，支持暂停、继续和取消。
- 失败任务可展开查看原因并点击“重试失败”；临时网络错误会有限重试。
- 已下载标记及时更新，重复提交时跳过已完成的集数。
- 自定义保存目录和默认画质，视频按剧名分文件夹保存。
- 单个 EXE 分发，自动管理运行缓存；重复打开会前置已有窗口。
- 统一程序与窗口图标，关闭窗口后清理本应用启动的后台进程。

公开版不附带第三方剧集简介、封面或历史剧库快照。默认使用在线搜索，也可以自行构建本地索引。

## 下载与使用

环境要求：Windows 10/11 64 位，已安装 Microsoft Edge 或 Google Chrome。程序优先使用 Edge，并为本应用使用独立的浏览器配置目录。

1. 打开 [Releases](https://github.com/shu4746-cloud/hongguo-downloader/releases/latest)，下载 `hongguo-downloader.exe`。
2. 双击启动。首次运行需要释放内嵌资源，之后会复用缓存。
3. 输入剧名并搜索，点击结果进入剧集详情。
4. 选择集数和画质，点击“开始下载”。
5. 完成后点击任务卡上的“打开目录”。

点击右上角设置按钮，可以修改保存位置、默认画质和并发数。

### 从旧版升级

1. 等待正在下载的任务完成，或取消任务，然后关闭旧版窗口。
2. 从 [Releases](https://github.com/shu4746-cloud/hongguo-downloader/releases/latest) 下载新的 `hongguo-downloader.exe`，替换旧 EXE 后启动。

设置和已下载视频会保留，不需要删除数据目录。运行中的任务不会跨重启恢复；重新选集时会跳过已有文件。

| 操作 | 行为 |
| --- | --- |
| 单击集数 | 选中或取消选中 |
| 按住鼠标拖动 | 连续选择或取消多个集数 |
| 追更 | 选择当前保存目录中尚未下载的集数，不是自动定时追更 |
| 暂停 | 当前正在下载的集继续完成，随后不再开始新集 |
| 取消 | 中断当前请求，并移除该任务尚未开始的集数 |
| 重试失败 | 保留成功结果，仅重新下载该任务失败的集数 |
| `Ctrl+K` | 聚焦搜索框 |
| `Esc` | 关闭设置弹窗或退出搜索框焦点 |

任务队列保存在内存中，重启后不会自动恢复。重新选集下载时会跳过已有文件；未完成的单集会重新下载，**不提供字节级断点续传**。

## 文件与数据位置

分发、移动或复制程序时，只需要 EXE。运行时仍需要在本机保存设置、缓存和下载内容。

| 内容 | 默认位置 |
| --- | --- |
| 下载视频 | 用户“视频”目录下的 `红果下载器`，可在设置中修改 |
| 设置、缓存、日志 | `%LOCALAPPDATA%\HongguoDownloader\data` |
| 解包后的运行资源 | `%LOCALAPPDATA%\HongguoDownloader\app-<资源版本>` |
| 独立浏览器配置 | `%LOCALAPPDATA%\HongguoDownloader\browser-profile` |

设置文件为 `data\settings.json`，启动日志为 `data\launcher.log`，下载错误日志为 `data\logs\download-errors.jsonl`。程序使用本机回环地址启动界面服务，不向局域网开放监听。

下载错误日志会对链接、设备标识等信息进行脱敏。反馈问题前仍请检查内容，只提供与故障有关的记录。

## 从源码运行

开发与测试使用 Node.js 24，未引入 npm 依赖。

```powershell
git clone https://github.com/shu4746-cloud/hongguo-downloader.git
cd hongguo-downloader
node src/gui.mjs
```

然后在浏览器打开 `http://127.0.0.1:7790`。直接运行源码时，默认数据和下载目录位于 `src` 下；可以用 `HG_DATA_DIR`、`HG_DEFAULT_SAVE_DIR` 环境变量指定其他位置。

### 可选：构建自己的本地索引

此操作会联网读取平台当前可用的剧集信息，结果取决于接口状态，不保证固定条目数。下面将索引保存到 EXE 使用的数据目录：

```powershell
$env:HG_DATA_DIR = Join-Path $env:LOCALAPPDATA 'HongguoDownloader\data'
node src/indexer.mjs build
node src/indexer.mjs stats
```

索引存储为 `out\index\library.json`。`build --force` 会重新构建；索引是本地运行数据，不应提交到仓库或随代码许可证再分发。

## 构建单文件 EXE

在 Windows 上运行：

```powershell
.\scripts\prepare-node.ps1
.\build.ps1
```

准备脚本从 Node.js 官方站点下载固定版本 **v24.22.3** 的 Windows x64 运行时，并对照官方 `SHASUMS256.txt` 校验下载文件。运行时保存在 `.node-runtime`，不会提交到 Git。`build.ps1` 也会在需要时自动调用准备脚本。

构建使用系统 .NET Framework 的 C# 编译器，将运行时、界面和源码资源封装到一个 EXE；无需安装 .NET SDK。

输出：

- `dist/红果下载器.exe`
- `dist/SHA256SUMS.txt`

运行时及第三方许可文本随 EXE 内嵌，解包后保存在运行资源的 `licenses` 目录。项目的 GitHub Actions 工作流会运行回归测试、构建 EXE 并上传构建产物。

## 测试

```powershell
node --test ui-regression.test.cjs tests/backend.test.mjs tests/reliability.test.mjs
```

当前 **39 项离线回归测试通过**，覆盖选集与拖选、默认画质、任务调度、取消、失败重试、设备身份共享、重试等待上限、备用地址使用、错误脱敏和文件保存等。

2.0.2 已完成 315 集任务的实机复测，经重试补齐后：**315/315 完成、0 失败**，已完成的文件直接跳过。文件检查确认没有缺集、无效容器或残留临时文件，原有文件未被改动。实际窗口启动、重复打开、搜索、选集、设置保存和关窗清理也已验证。实机结果代表本次验证，不保证平台接口始终可用。

## 常见问题

**双击后没有打开窗口？**

确认已安装 Edge 或 Chrome，查看 `%LOCALAPPDATA%\HongguoDownloader\data\launcher.log`。首次启动比后续启动慢一些。

**为什么不是每部剧都有 1080p？**

画质来自片源接口。所选画质不存在时，程序会使用接口返回的可用版本。

**为什么点击暂停后仍有下载？**

暂停会让当前集完成后再停；需要立即中断时使用取消。

**搜索或下载突然失败？**

展开任务卡查看失败详情。网络恢复或提示的等待时间过去后，点击“重试失败”即可补下失败集数，成功结果会保留。

临时网络错误会有限重试；服务器要求较长时间后再试时，程序会停止自动重试并给出提示。在线功能依赖平台接口和网络状况，接口变化可能影响可用性。反馈问题时请提供版本、操作步骤和必要的错误记录；不要上传设备身份缓存、浏览器配置、视频或完整运行缓存。

**免安装为什么还会生成文件？**

单文件指分发入口只有一个 EXE。运行时会自动释放资源并保存设置，不需要手工安装；视频保存位置与运行缓存目录相互独立。

## 许可证与第三方内容

项目代码与文档按 [MIT License](LICENSE) 提供。Node.js 及其内置组件保留各自的许可证，详情见 [第三方说明](THIRD_PARTY_NOTICES.md)。代码许可证不授予剧集、封面、简介、商标或其他第三方内容的使用权。

## 支持项目

如果这个工具对你有帮助，欢迎 Star，也欢迎自愿打赏。

打赏地址：

```text
TT9tkV2dDMJfuuWnfhGHUdEDDCTym1M8cK
```

打赏不影响开源使用，也不提供额外功能或服务承诺。
