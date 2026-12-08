# BiliGo

BiliGo 是一款 Windows 桌面下载器，用来从 Bilibili 下载视频、音频、封面、字幕和弹幕。你可以解析一个视频、合集或收藏夹，选择需要的内容加入队列，也可以在弹幕工坊里把已有的弹幕 XML 制作成字幕或视频。

![BiliGo 下载中心，包含链接输入、下载内容和格式选项](docs/screenshots/home.png)

## 下载与运行

在 [GitHub Releases 最新版本](https://github.com/Chinsir0214/BiliGo/releases/latest) 的 **Assets** 中选择 Windows x64 安装包或便携版。

- **安装版**支持选择安装位置，也可以在应用设置中检查更新。
- **便携版**下载后直接运行，适合无需安装的场景。

两个版本都随附 yt-dlp 和 FFmpeg。各版本的中英文变更记录见 [更新日志](CHANGELOG.md)。

## 项目功能

- **下载中心**支持 BV、AV 视频链接、b23.tv 短链、多分 P 视频、合集和收藏夹。收藏夹会列出全部条目，并标明失效项。需要账号的内容可以通过哔哩哔哩 App 扫码登录后再解析。
- **媒体与字幕**可以同时下载视频和音频，也可单独保存其中一种。视频容器支持 MP4、MKV 和 WebM，音频可保留原格式或转为 M4A、MP3、Opus、FLAC。可选择封面、字幕语言、弹幕 XML，以及嵌入封面、元数据、章节或字幕。资源未列出字幕语言时，会使用已保存的语言设置。
- **队列与任务记录**支持批量加入、取消和重试，重启后可以恢复待处理任务。下载目录、文件名模板、并发数、分片线程、限速和重试次数可在设置中调整。任务记录可打开已下载的文件或所在目录。
- **弹幕工坊**可从任务记录带入 XML 和视频，也支持选择本地文件，支持常规与高级弹幕（Mode 6/7 与 Mode 9 BAS）。调整显示区域、字号、不透明度和滚动时长后，可在指定时刻查看单帧预览。只选 XML 即可导出 ASS 字幕；选择视频后，还可生成支持 60/120 fps 烧录的 MP4 或带可开关字幕轨的 MKV。导出会保留源文件，遇到同名文件时自动编号。

![BiliGo 弹幕工坊，左侧调整弹幕样式，右侧查看单帧预览并导出](docs/screenshots/danmaku-studio.png)

## 从源码运行

准备 Windows x64 和 Node.js 22 或更高版本。在项目根目录打开 PowerShell，安装依赖、下载并校验项目指定版本的工具，然后启动应用。

```powershell
npm ci
.\scripts\fetch-tools.ps1
npm start
```

工具版本、来源和 SHA-256 校验值见 [随附工具说明](tools/README.md)。

### 检查与打包

```powershell
npm run check
npm run typecheck
npm test
npm run verify:tools
npm run dist
```

Windows 安装包和便携版生成在 `release/` 目录。Windows CI 还会核对仓库文件的路径和大小，生成测试覆盖率报告，检查生产依赖安全公告，并构建 Windows 应用以校验随包工具的哈希。

## 本地数据与日志

在 Electron 用户数据目录中，`bili-go-auth/` 保存登录 Cookie 和账号资料，`bili-go/` 保存下载设置、队列和任务记录。应用日志位于 `bili-go/logs/biligo.log`。

## 使用说明

BiliGo 按现状提供，供个人使用。下载和使用内容时，请遵守适用的权利和使用条款。
