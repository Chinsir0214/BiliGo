# 更新日志 · Changelog

## 1.9.5

### 简体中文

- 加快长视频弹幕压制。符合分段条件的 MP4/MOV 优先读取容器时间表来判断帧率。修改弹幕样式后再次导出时，可复用同一视频的探测结果。
- 修复音频长于画面时尾段导出失败的问题。硬件编码失败或切回单进程前会清理废弃分段，减少临时磁盘占用。软件编码最多同时处理 12 段，并根据字幕大小和可用内存调整并发数。
- 改进 Windows 下的文件占用重试和进程清理，修复部分 Intel QSV、AMD AMF 初始化失败后无法切换到软件编码的问题。
- 弹幕工坊新增高级排版与过滤选项，支持防挡字幕、允许重叠、合并重复弹幕、自适应滚动速度、类型屏蔽和同屏上限。
- 改进长视频弹幕分段下载与 XML 元数据保留，修复显示区域比例、竖屏字号、组合表情宽度和弹幕碰撞问题。
- 修复 `/x/v2/dm/web/view` Protobuf 下载（避免因 HTTP 404 回退至旧版 `list.so`）与 `.BIN` 特殊弹幕 CDN 链接；改进 Mode 7 脏 JSON 解析、SVG `A`/`a` 弧线、`\fry` 旋转符号、HTML5 舞台自动识别、首尾空格保留及裁剪路径预算，以及 Mode 9 BAS 语法、路径填充与宽高比、3D 旋转和 `special` 类型屏蔽。

### English

- Sped up long video exports. For MP4 and MOV files eligible for segmented encoding, BiliGo checks container timing tables first and reuses frame rate results when you change danmaku styles.
- Fixed final segment failures when audio outlasts video. BiliGo now removes discarded segments before retrying and limits software encoding to 12 concurrent segments, adjusting for subtitle size and available memory.
- Improved retries for locked files and process cleanup on Windows. Fixed software fallback after certain Intel QSV and AMD AMF initialization failures.
- Added advanced danmaku controls for subtitle protection, overlap, duplicate merging, adaptive speed, type filters, and on-screen limits.
- Improved segmented downloads for long videos and XML metadata preservation. Fixed display area sizing, portrait font scaling, emoji measurement, and collision handling.
- Fixed `/x/v2/dm/web/view` Protobuf downloads (avoiding HTTP 404 fallback to legacy `list.so`) and `.BIN` special CDN URLs. Improved Mode 7 dirty JSON parsing, SVG `A`/`a` arcs, `\fry` rotation sign, HTML5 stage auto-detection, leading/trailing space preservation, and clipped path budgets, as well as Mode 9 BAS syntax, path fill and aspect ratio, 3D rotation, and `special` blocking.

## 1.8.1

### 简体中文

- 清理下载、弹幕、渲染层与样式中的冗余代码、死分支和重复校验，统一 HTTP 客户端调用签名，并收紧请求参数与路径/URL 的边界检查。
- 精简无用注释与测试辅助代码，并同步更新 `DESIGN.md` 与 `tools/README.md`。

### English

- Removed redundant code, dead branches, and duplicate validation across download, danmaku, renderer, and style modules, unified HTTP client call signatures, and tightened boundary checks for request parameters, paths, and URLs.
- Cleaned up unused comments and test helpers, and updated `DESIGN.md` and `tools/README.md`.

## 1.8.0

### 简体中文

- 弹幕下载改用 WBI 签名的 `web/view` 与分段 `seg.so` Protobuf 接口获取完整弹幕，并在需要时自动回退至 `list.so` XML。各分段在合并时会自动去重和排序，同时拉取白名单内的 `specialDms` 扩展包（Mode 9 BAS），并过滤旧版 Mode 8 代码弹幕。
- 新增高级弹幕渲染：Mode 6 逆向滚动弹幕使用独立轨道，Mode 7 弹幕支持定位、旋转、透明度渐变、缓动与 SVG 路径转换；Mode 9 BAS 弹幕通过独立的 Electron Canvas2D 渲染器与 FFmpeg 稀疏活动窗口合成来支持 MP4 烧录和单帧预览，MKV 则保留无损流复制并提示格式差异。
- 无需 `ffprobe` 即可解析视频色彩矩阵（`YCbCr Matrix`，如 `TV.709`），拖动预览时间轴时会缓存视频探测和 ASS/BAS 编译结果，并将打包的 Electron 语言包精简为 `zh-CN` 和 `en-US` 以减小安装包与解压体积。

### English

- Switched Bilibili danmaku download to WBI-signed `web/view` and segmented `seg.so` Protobuf fetching with automatic `list.so` XML fallback. Segments are deduplicated and sorted, whitelisted `specialDms` packages (Mode 9 BAS) are fetched, and legacy Mode 8 code comments are filtered out.
- Added advanced danmaku rendering: reverse-scrolling comments (Mode 6) use dedicated lanes, and Mode 7 comments support positioning, rotation, alpha fades, easing, and SVG paths. Mode 9 BAS comments render in MP4 burn-in and single-frame previews via an isolated Electron Canvas2D renderer with sparse active-window FFmpeg compositing, while MKV keeps lossless stream-copy with a format hint.
- Parsed video color matrices (`YCbCr Matrix`, such as `TV.709`) without `ffprobe`, cached video probe data and ASS/BAS compilation across preview scrubs, and pruned Electron locale packs to `zh-CN` and `en-US` to reduce installer and unpacked package size.

## 1.7.3

### 简体中文

- 弹幕工坊的 1080p 基准字号调为 36 px。滚动、置顶和置底弹幕各自分配轨道。默认 50% 显示区域下，滚动弹幕可覆盖整个画面，最多使用 30 条轨道，置顶和置底弹幕各最多使用 15 条。
- 轨道位置和字号随视频高度缩放。使用相同的显示区域和基准字号时，不同分辨率下的轨道容量一致。

### English

- Danmaku Studio now uses a 36 px base font size at 1080p. Scrolling, top-fixed, and bottom-fixed comments use separate lanes. At the default 50% display area, scrolling comments can use up to 30 lanes across the full frame, and top-fixed and bottom-fixed comments can each use up to 15 lanes.
- Lane positions and font sizes scale with video height. The same display area and base font size provide the same lane capacity across resolutions.

## 1.7.2

### 简体中文

- 弹幕工坊并排显示视频格式和弹幕帧率，预览、导出按钮和合成进度在 1000×700 窗口中也能同时看到。选择 XML 和视频的对话框现在有明确的标题。
- 仅选择 XML 时，仍可导出 ASS 字幕。视频选项会暂时停用，并提示添加视频后可合成 MP4 或 MKV。选用 MKV 时，工坊会提示可开关的弹幕字幕轨随播放器帧率渲染。
- 调整弹幕样式或预览时间时，工坊会保留上一帧并显示加载提示，预览失败时会在预览区显示原因。合成期间按钮显示「合成中…」，导出失败有独立的错误样式，成功提示只显示文件名。并行导出 ASS 和视频时，视频合成成功后，「打开输出目录」会指向视频的输出目录。
- 下拉菜单会按可用空间向上或向下打开，单选菜单用勾号标记已选项，多选菜单用复选框标记。Windows 高对比度主题下，当前导航项、菜单选中项及其键盘焦点、开关和进度条也更易辨认。
- 任务记录在标题旁标出「完成」「失败」或「已取消」，并在详情中保留失败原因。
- 下载中心在隐藏字幕语言选项时会用两列排布格式设置，较矮的窗口可在选集列表中看到更多条目。也可以拖动侧栏顶部的 BiliGo 标识移动窗口。
- 「恢复默认设置」移至设置页底部，并说明会重置下载、界面和性能选项。

### English

- Danmaku Studio puts video format and comment frame rate side by side. The preview, export buttons, and rendering progress are visible together in a 1000×700 window. XML and video file pickers now have distinct titles.
- You can export ASS subtitles with just an XML file. Video controls stay disabled and prompt you to add a video for MP4 or MKV export. Selecting MKV shows that the switchable danmaku subtitle track renders at the player's frame rate.
- When you adjust the style or preview time, the studio keeps the last frame visible with a loading indicator. Preview errors appear in the preview area. The render button shows when rendering is in progress, export errors use a distinct style, and successful exports show only the filename. When exporting ASS and video concurrently, the output folder button opens the video's folder once rendering succeeds.
- Dropdowns open above or below depending on available space. Single-select menus mark the chosen option with a checkmark, and multi-select menus use checkboxes. Windows high-contrast themes make active navigation, selected menu items and their keyboard focus, switches, and progress bars easier to distinguish.
- Task history displays a Completed, Failed, or Cancelled label next to each title and keeps the reason for a failure in the details.
- The Download Center uses two columns for format settings when the subtitle language picker is hidden, and the selection list shows more items in shorter windows. Drag the BiliGo brand area at the top of the sidebar to move the window.
- Restore Defaults now appears at the bottom of Settings and explains that it resets download, interface, and performance options.

## 1.7.1

### 简体中文

- 弹幕工坊烧录 MP4 时，可在「弹幕帧率」中选择「源帧率」「60fps 流畅弹幕」（默认）或「120fps 流畅弹幕」。
- 选择 60fps 或 120fps 后，BiliGo 会先复制低帧率视频的画面，再在每一帧上绘制弹幕，让 24fps、30fps 视频中的滚动弹幕移动得更平滑。已达到或超过目标帧率的视频会保留原帧率。
- 切换到 MKV 会暂时禁用帧率菜单。BiliGo 会直接复制视频，并添加可开关的弹幕字幕轨。切回 MP4 后会恢复之前的选择。

### English

- When burning comments into an MP4 in Danmaku Studio, you can keep the source frame rate or choose 60 fps (the default) or 120 fps.
- At 60 or 120 fps, BiliGo duplicates frames from lower-frame-rate videos before drawing comments on each frame. Comments scroll more smoothly on 24 and 30 fps footage. Videos already at or above the target keep their original frame rate.
- Switching to MKV disables the frame rate menu. BiliGo copies the video and adds a subtitle track you can turn on or off. Switching back to MP4 restores your previous selection.

## 1.7.0

### 简体中文

- 弹幕工坊成为独立页面，集中提供 ASS 字幕导出、MP4 烧录和 MKV 可开关字幕封装。从任务记录打开时会带入对应的 XML 和视频，也可以直接选择本地文件。
- 可调节弹幕显示区域、字号、不透明度和滚动时长。FFmpeg 默认在可见弹幕最多的时段生成单帧预览，也可拖动滑块查看指定时刻。单独打开 XML 时使用 1080p 底图预览。
- 滚动弹幕可在间距足够时共用一行。后发弹幕若会追上前一条，会另找可用轨道。字号随视频高度缩放，排布时会按较窄的宽度估算 ASCII 字母和数字。
- 切换输入后，合成进度仍显示正在处理的视频文件名。导出完成后，可打开当前输入对应的输出目录。空的暂存目录会自动清理。
- 修复 Windows 程序文件使用默认 Electron 图标的问题。打包的 BiliGo 主程序现已嵌入项目图标。

### English

- Moved ASS, MP4, and MKV export into Danmaku Studio. Open a task history entry to load its XML and video together, or choose local files directly.
- Adjust how much of the frame comments occupy, their font size and opacity, and how long they take to scroll across the screen. FFmpeg renders a single-frame preview at the selected time, starting where the most comments are visible. XML-only previews use a 1080p background.
- Scrolling comments now share a row as soon as there is room. Faster comments use another row when they would catch up with an earlier comment. Font sizes scale with video height, and row placement accounts for the narrower width of ASCII letters and digits.
- Video export progress shows the source filename even after you switch inputs. When an export finishes, you can open the output folder for the current source. Empty staging folders are removed after use.
- Fixed the Windows app icon. The packaged BiliGo executable now embeds the project icon.

## 1.6.1

### 简体中文

- 更新应用更新检查所使用的 YAML 解析器，修复一项高危拒绝服务漏洞。[安全公告](https://github.com/advisories/GHSA-2883-xcg3-v3hh)

### English

- Updated the YAML parser used by the app's update checker to fix a high-severity denial-of-service vulnerability. [Security advisory](https://github.com/advisories/GHSA-2883-xcg3-v3hh)

## 1.6.0

### 简体中文

- 任务记录支持将已下载的弹幕 XML 导出为 ASS 字幕。记录中带有视频时，还可以生成带烧录弹幕的 MP4，或带可开关 ASS 字幕轨的 MKV。导出保留原文件。
- 修复部分扫码登录失败的问题。Bilibili 返回的票据需要重定向时，应用现在可以正确取得会话 Cookie。
- 视频、合集或收藏夹未提供字幕语言列表时，字幕下载与嵌入会使用已保存的语言设置。设置为空时使用全部可用语言。
- 批量任务未能加入队列时，选择面板会保留原有勾选项，方便直接重试。

### English

- Task history can export downloaded danmaku XML as an ASS subtitle file. For records that also contain a video, it can burn the comments into a new MP4 or add a switchable ASS track to a new MKV. Both options preserve the original files.
- Fixed QR sign-in when Bilibili returns a ticket that requires a redirect to retrieve the session cookie.
- Subtitle downloads and embedded subtitles now use the language setting when a video, collection, or favorite has no language list. An empty setting uses all available languages.
- When a batch cannot be queued, the selection stays open with the same items checked so you can retry it.

## 1.5.1

### 简体中文

- 禁用表单控件时，只给控件本身添加底色，外围标签保持原样。此调整也适用于设置页的音频格式选项。
- 字幕语言等多选控件的长文本保持单行，超出部分省略，悬停可查看完整内容，并与相邻选择框对齐。
- 调整 1000×700 紧凑窗口下下载中心的间距，避免下载按钮被裁切。底部路径保持单行，悬停可查看完整路径。
- 恢复下载队列时保留任务顺序，正在下载的任务排在等待中的任务之前。
- 常规页面的提示消息在内容区居中，打开对话框时在整个窗口居中。对话框关闭按钮使用圆角焦点框，滚动时固定顶栏边缘更易辨认。

### English

- Removed the disabled background fill from outer form field labels (such as disabled audio format in Settings) so only the disabled control itself is shaded.
- Kept long multi-select labels (such as subtitle languages) on a single truncated line with hover tooltips, matching adjacent select height and alignment.
- Refined compact `1000x700` download-center spacing and single-line footer truncation with full-path tooltips so the primary download button stays unclipped.
- Preserved restored queue order (`downloading` tasks ahead of `queued` tasks) when reloading active downloads.
- Centered toast notifications within the main content area during normal navigation and across the full window while dialogs are open, rounded the dialog close-button focus ring, and added subtle sticky topbar separation on scroll.

## 1.5.0

### 简体中文

- 加强本地路径和 IPC 校验。打开目录要求目标已存在，播放本地文件要求目标是可播放的普通文件，系统打开失败时会显示错误。内容安全策略限制内联样式和渲染进程对外连接，同时阻止 Electron 权限请求与 webview 挂载。
- 增加单实例锁，JSON 数据使用原子写入，支持从备份恢复和在 Windows 上重试重命名。队列会单独处理损坏条目，批量提交任务只写入一次。
- 下载文件移入目标目录时支持跨卷原子复制，并清理遗留暂存目录。暂存清理和保存失败分开处理。下载长期无响应会超时，取消或退出会终止进程树。改进了弹幕解码和资源解析，支持展开 b23.tv 短链、保留单分 P 视频标题与封面，修正预发布版本比较，并在保存扫码登录 Cookie 前校验其有效性。
- 渲染进程与主进程分别整理为 ES 和 CommonJS 模块。支持按 Enter 解析链接、清空历史前确认和按需加载缩略图。改进无障碍与 WCAG 对比度，修复提示消息层级，以及重试、账号和设置操作中的异步冲突。
- 增加递归语法检查（`npm run check`）、TypeScript `checkJs` 检查（`npm run typecheck`）及工具哈希校验（`npm run verify:tools`），扩展单元测试，并收紧 CI 检查和仓库忽略规则。

### English

- Hardened local path and IPC validation: `shell:open` now requires an existing directory, `video:play-local` requires a regular playable media file, shell open errors are surfaced instead of ignored, CSP disables inline styles and external renderer connections, and Electron permission requests and webview attachments are blocked.
- Added single-instance locking, atomic JSON writes with backup fallback and Windows rename retries, per-item queue recovery that isolates damaged entries instead of halting the queue, and single-write batch task submission.
- Improved download workspace publishing, process lifecycle, danmaku decoding, and resource parsing: separated staging cleanup from commit failures, added cross-volume atomic copies and orphaned staging cleanup, added silent-stall timeouts and process-tree termination on cancel/quit, resolved `b23.tv` short links, preserved single-part titles and thumbnails, fixed SemVer prerelease update comparisons, and verified QR-login cookies before saving them to disk.
- Split the renderer and main process into focused ES and CommonJS modules, added Enter-to-parse form submission, confirmation before clearing history, on-demand thumbnail loading, accessibility and WCAG contrast fixes, and fixed toast stacking and retry/account/settings async races.
- Added recursive syntax checks (`npm run check`), TypeScript `checkJs` verification (`npm run typecheck`), tool hash verification (`npm run verify:tools`), expanded unit test coverage, and hardened CI and repository ignore rules.

## 1.4.4

### 简体中文

- Windows 界面统一使用 Microsoft YaHei UI 显示中文和拉丁文字，缺少该字体时使用 Microsoft YaHei 或系统无衬线字体。下载百分比、速度、剩余时间和媒体时长使用等宽数字，方便对照。
- 导航、操作按钮、空状态和表单控件改用随包提供的九个 Microsoft Fluent Regular SVG 图标。图标可离线显示，兼容 Windows 高对比度模式，图标资源约减少 860 KiB。

### English

- Unified Chinese and Latin text across the Windows interface with Microsoft YaHei UI, falling back to Microsoft YaHei or the system sans-serif. Download percentages, speeds, remaining times, and media durations use tabular digits for easier comparison.
- Replaced the icon font with nine bundled Microsoft Fluent Regular SVGs for navigation, actions, empty states, and form controls. The icons work offline and support Windows high-contrast mode. Bundled icon resources are about 860 KiB smaller.

## 1.4.3

### 简体中文

- 按需加载历史和设置控件，并将更新检查推迟至首屏显示后，使下载中心更快打开。
- 弹幕解压和 XML 校验移至可复用的后台线程，减少大量弹幕对界面响应的影响。
- 按帧合并进度更新，下载中心不可见时暂停绘制进度。
- 大文件复制移至主线程之外。复制期间退出时，应用会先完成文件保存并记录结果。

### English

- Opened the download center sooner by loading history and settings controls on demand and checking for updates after the first screen appears.
- Moved danmaku decompression and XML validation to reusable background threads so large downloads keep the interface responsive.
- Batched progress updates by frame and paused progress rendering while the download center is hidden.
- Moved large output file copies off the main thread. When quitting during a copy, BiliGo finishes saving the files and records the result before it exits.

## 1.4.2

### 简体中文

- 统一下载中心、任务记录和设置页的按钮、表单控件和状态样式。
- 改善较小窗口中下载选项、项目列表和任务操作的布局。
- 使键盘焦点更清晰，改进屏幕阅读器标签，并隐藏加载失败的封面和头像。

### English

- Unified the look of the download center, task history, and settings with consistent buttons, form controls, and status indicators.
- Improved how download options, item lists, and task actions fit in smaller windows.
- Made keyboard focus easier to see, improved screen-reader labels, and hid broken cover and avatar images.

## 1.4.1

### 简体中文

- 移除下载页面顶部的介绍横幅，把输入表单移到更靠上的位置。
- 使等待中、已恢复和已完成的队列状态更易区分。完成提示不会打断当前操作。
- 改进屏幕阅读器播报，重复提示能完整展示，并响应系统的减少动态效果偏好。

### English

- Simplified the download screen by removing the introductory banner and bringing the form closer to the top.
- Made queue status clearer for waiting, restored, and completed downloads, and kept completion notifications from interrupting the current task.
- Improved screen-reader announcements, made repeated notifications stay visible for their full duration, and reduced motion when requested by the system.

## 1.4.0

### 简体中文

- 修复登录与退出同时进行时，退出后可能恢复旧会话的问题。
- 保留损坏的下载队列文件以便恢复，改进对中断任务和旧版任务记录的还原。
- 无论是在下载表单、保存的设置还是队列任务中，仅音频模式的附件选项和下载线程数设置均保持一致。
- 修复多分 P 视频的弹幕下载，并在某个分 P 的弹幕无法下载时给出更清楚的提示。
- 调整空状态和设置布局，改进打开或关闭对话框时的键盘焦点行为。
- 将随附 FFmpeg 固定到 2026 年 10 月月末构建，恢复新检出仓库和 Windows CI 环境中的工具下载。

### English

- Fixed a sign-in and sign-out race that could restore a previous login session after signing out.
- Preserved damaged download queue files for recovery and improved how interrupted tasks and task history from earlier versions are restored.
- Kept audio-only attachment options and download thread settings consistent between the download form, saved settings, and queued tasks.
- Fixed danmaku downloads for multi-part videos and clarified errors when a part's danmaku cannot be downloaded.
- Refined empty states and the settings layout, and made keyboard focus more predictable when opening and closing dialogs.
- Updated the bundled FFmpeg to the pinned October 2026 month-end build, restoring tool downloads for fresh checkouts and Windows CI.

## 1.3.0

### 简体中文

- 增加持久化下载设置，重启应用后可恢复队列。
- 支持配置并发数，保存文件时避免重名覆盖，并清理失败或取消的下载。
- 改进账号会话、合集和收藏夹解析，包括对收藏夹中失效条目的处理。
- 改善下载进度和错误提示，加强资源解析和本地文件处理。

### English

- Added persistent download settings and queue recovery after restarting the app.
- Improved task handling with configurable concurrency, collision-safe file publishing, and cleanup of failed or cancelled downloads.
- Improved account session handling and collection/favorite parsing, including unavailable favorite items.
- Added clearer download progress and error reporting, plus safer resource parsing and local file handling.

## 1.2.0

### 简体中文

- 完善下载队列，任务可持久保存，并可配置并发数。
- 支持单个视频、多分 P 视频、合集和收藏夹。
- 增加视频、音频、封面、字幕和弹幕下载模式。
- 增加画质、容器、文件名、限速、重试、分片线程和元数据选项。
- 支持扫码登录以访问需要账号的内容。
- 增加任务记录、重试、取消、本地文件操作和更新检查。
- 改进输入校验、未完成文件清理、进度报告和本地路径安全。
- 修复包含 BV 号的合集链接被识别为单个视频的问题。

### English

- Added a more complete download queue with persisted tasks and configurable concurrency.
- Added support for single videos, multi-part videos, collections, and favorites.
- Added video, audio, cover, subtitle, and danmaku download modes.
- Added quality, container, filename, rate limit, retry, fragment-thread, and metadata options.
- Added QR-code login for content that requires an account.
- Added task history, retry, cancellation, local-file actions, and update checking.
- Improved validation, partial-file cleanup, progress reporting, and local path safety.
- Fixed collection URLs that also contain a BV id being treated as a single video.
