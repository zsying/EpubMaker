# 排查手册

按现象查。都是实际踩过的，不是推测。

## 构建与开发

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `wails3 build` / `wails3 dev` / `wails3 package` 跑不动 | 它们是 go-task 的薄壳，Taskfile 里的 shell 包装在本机跑不了（`gradlew` 无扩展名、`.bat` 也被拒） | 用 `run.ps1 build` / `run.ps1 dev` / `run.ps1 mobile`（各自调 `app/build-windows.ps1`、`app/dev-windows.ps1`、`app/cmd/mobile/build-android.ps1`）。CLI 只留 `generate syso` 与 `android overlay:gen` |
| `run.ps1 dev` 里 vite 已 `ready`，窗口迟迟不出现 | 之后还要编一遍 Go（含 modernc.org/sqlite）并链 `.syso`，冷启动几十秒 | 等 `==> Launching EpubMaker`；别 Ctrl+C |
| `run.ps1` 报 `required tool not found: go` | 在精简过的环境里跑（如只有 `.CPL` 的 `PATHEXT`、没有 Go 在 PATH） | 补 `$env:PATHEXT`、`$env:LOCALAPPDATA`、`$env:GOCACHE`，并把 `D:\Program Files\Go\bin` 加进 PATH |
| 启动报端口被占用 | 上次残留的 vite 子进程占着 7800（`strictPort: true`，直接报错而不是静默死等） | `taskkill /F /IM node.exe` |
| `(Get-Item EpubMaker.exe).VersionInfo` 里 `CompanyName` / `ProductName` 全空，但 `FileVersionRaw` 有 0.4.0.0 | 版本资源写的是**语言中立**的 `StringFileInfo` 表（`000004b0`，v3 模板与 v2 时代相同），本机 PS 5.1 的 .NET 读取器不回退到中立表 | 资源本身是完整的（用 PE 资源查看器能看到 6 个键）；这是读取端的毛病，不是构建坏了，v2 时代一模一样。要断言构建产物，看 `wails3 generate syso` 的输入 `build/windows/info.rendered.json` |
| 打包报 `open epubFileIcon.png: file does not exist` | 该错误来自 v2 的 `info.fileAssociations[].iconName` 约定；v3 只从 `application.Options.FileAssociations` 取扩展名 | 图标在 `app/build/windows/icon.ico`，`.epub` 关联在 `main.go` 的 `FileAssociations`，不再需要 png |
| 桌面 CDP 端口一直不开（`127.0.0.1:9222` refuse） | v3 只合并 `application.Options.Windows.AdditionalBrowserArgs`，环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 被忽略 | `main.go` 的 `debugArgs()` 读 `EPUBMAKER_DEBUG_PORT` 并自己拼 `--remote-debugging-port`；发布版（`production` tag）没有 devtools，要用 `-Dev` 构建才能连 |
| `wails3 generate syso` 找不到 / syso 没被链接 | syso 必须落在被 `go build` 的包目录（`app/`），且构建后要删掉，否则下次构建会带着旧图标和旧版本号 | `build-windows.ps1` 生成 `app/wails_windows_amd64.syso`，`go build .` 后 `Remove-Item` |
| `makensis` 找不到 / NSIS 步骤失败 | 本机没装 NSIS，且 `Resolve-Tool` 的回退路径也没命中 | `winget install -e --id NSIS.NSIS`；脚本默认找 `C:\Program Files (x86)\NSIS\makensis.exe` |
| `.epub` 双击打不开 | 用的是解压版 exe（没有注册表项） | 装 NSIS 版。关联来自 `application.Options.FileAssociations`，`main.go` 把命令行里的 `.epub` 排进 `QueueOpen` 并在窗口起来后导入 |
| 运行 exe 报 `frontend not built (web/dist missing)` | 旧实现从磁盘读 `web/dist`，二进制移走就找不到 | 已改 `//go:embed all:frontend/dist`。构建时 `scripts/sync-frontend-dist.js` 把 `web/dist` 镜像到 `app/frontend/dist` |
| `vite build` 中断 | 沙箱拦 `emptyOutDir` 的批量删除 | 已设 `emptyOutDir:false`；必要时手清 `web/dist` 里旧哈希残留 |
| 打包后二维码一直转圈 / 某个 `assets/*.js` 404 | `emptyOutDir:false` 让旧包靠 `scripts/sync-frontend-dist.js` 清理，而它的"存活集合"只读根目录文件。`import('qrcode')` 拆出的 chunk 只被 `assets/index-*.js` 提到，于是被当垃圾删掉（`vite dev` 不清理，所以只在装机后暴露） | 清理必须从根文件出发**递归**扫 chunk 提到的 chunk；判据是打开 Wi-Fi 传书页有没有 404 |
| 前端空白 / 满屏"后端未就绪" | 单独跑了 `npm run dev:web`：浏览器里没有宿主，`/wails/runtime.js` 是 404 | 用 `run.ps1 dev` / `build`。本应用无 HTTP，前端所有数据都走进程内绑定；只调样式时忽略数据报错 |

## 沙箱环境（WorkBuddy 预览时）

本机直接跑没这些限制；预览服务在沙箱里会拦批量文件删除（>50 个/次）：

- `modernc.org/sqlite` 会**卡住** → 涉及 SQLite 的测试必须 `dangerouslyDisableSandbox: true`。
- 删除整目录优先 `os.RemoveAll`，失败则 rename 到 `data/trash/_purged/` 保留区；**不要**逐文件 `os.Remove`
  （累计删除量会卡死进程）。目录移动用 `os.Rename`，不是删除，不受限。
- **整个目录凭空消失**：对项目内目录执行 `rmdir`/`rm -rf` 会级联蔓延到父目录
  （实测 `rmdir app/installer` 把整个 `app/` 挪进了回收站）。已跟踪文件用 `git checkout -- <dir>` 恢复；
  未跟踪文件去 `D:\$RECYCLE.BIN\<SID>\` 找 `$R*` 载荷拷回（`$I*` 是元数据，内含原路径）。

## 真机（Android）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 点输入框不出键盘，但 `mInputShown=true` | **设备输入法坏了，不是应用**：测试机 JEF-AN00 默认的 `com.tencent.wetype/.plugin.hld.WxHldService`（微信键盘的插件服务）IME 窗口是 `fmt=TRANSPARENT`、`mViewVisibility=0x0`，连系统设置的搜索框也画不出键盘 | 先 `adb shell settings get secure default_input_method` 看当前是哪个；`adb shell ime enable/set com.baidu.input_huawei/.ImeService` 换一个即可区分，验完 `ime disable` 还原 |
| 弹层里点输入框没键盘，`document.activeElement` 根本不是那个 `input` | 两层底部弹层叠着：`.sheet-mask` 都是 `inset:0` + 同一个 z-index，**DOM 靠后的那层收走了点击** | 一次只开一层（AGENTS 红线 18）。定位用 `document.elementFromPoint(x, y)` 看那一点到底命中了谁 |
| 二三级页面（LLM 配置、设置、诊断日志）里滑动返回，弹「再按一次退出 EpubMaker」而不是回去 | 文档被**整页加载**在该 URL 上（ROM 回收应用后恢复会话、深链），router 以 `idx = 0` 启动：页面层级是真的，历史栈是空的，`__wailsBack` 便交了 `false`。同一个页面上的返回按钮却会走 `backTo`——手势和按钮各说各话 | 现在手势在「没有可 pop 的」时走页面登记的上级（`setUpTarget`，`SubHeader` 的 `backTo` 就是它），未登记的回退书架，**只有四个 tab 根**仍交给原生退出。诊断：`history.state.idx` 与 `history.length` 一起看，前者为 0 而路径不是 `/` 就是这种情况。门禁 `back-up.cjs`（12 项）。详见 ADR-25 |
| 在「我的」/「生词本」/「AI」页点底部「书架」tab，**完全没反应**，看着像界面卡死 | 同一个 `idx = 0` 的整页加载状态，但这次卡在 tab 上：`MobileTabs` 的书架分支只有 `if (idx > 0) nav(-idx); return;`，idx 为 0 时直接返回（它假设"idx 0 = 已经在根上"） | 书架 tab 在 `idx === 0` 时 `replace` 到 `/`（根仍是唯一条目，一次返回即退出）。判据同上：`history.state.idx` 是 0 而 `location.pathname` 不是 `/`。门禁 `back-up.cjs` 的 `/me`、`/vocab`、`/ai` 三条。详见 ADR-58 |
| 首页书架上有弹层、或者正多选着书，滑动返回直接弹「再按一次退出 EpubMaker」 | 书架是根页（`idx = 0`），而 `__wailsBack` 原本只查 `idx > 0`——哨兵条目在主条目之上也没人问它。多选更是**没有注册**成一层（`useBackClose` 缺席） | 两处都要在：`Library.tsx` 里 `useBackClose(!!selection, …)`，`backNav.ts` 的 `__wailsBack` 先 `liveSentinel()` 再查 `idx`。门禁 `shelf-back.cjs`（12 项），变异任一处都会红 |
| 从书里返回书架，位置先对了一下又**跳回顶部**（浏览器门禁全绿，只有真机会） | 关书时书架重排（刚读的书挪到最前）。偏移在书架出现后 15~40ms 已恢复正确，约 150ms 后自己变成 0，**没有任何 JS 写入**。按帧（rAF）看，归零那一帧容器**没空**：卡片数不变、`scrollHeight` 只从 2555 掉到 2503——所以不是"空容器被 clamp"，是 **scroll anchoring** 在重排后把偏移按 0 重置 | `.lib-scroll { overflow-anchor: none }` 一行 CSS，重排照旧发生而偏移一动不动；JS 侧的 `SCROLL_HOLD_MS`（1.5s「按住」）留作兜底，`onPointerDown`/`onWheel`/`onKeyDown` 一碰就让路。诊断别用 `scrollTop` setter 打桩：描述符在 `Element.prototype` 上，从 `HTMLDivElement.prototype` 取是 undefined，探针会自己把 React 打崩（表现成「页面出错了 / reading 'set'」）。门禁 `shelf-scroll.cjs` 11 项，其中 `overflowAnchor === 'none'` 那条是线人。见 ADR-63 |
| 拖动/滑动在阅读器里**完全没反应**，`transform` 一直是 `none` | 手势根本没进 reader：常是 TOC 抽屉没关，`.drawer-mask` 铺在 `inset:0` 上。收抽屉要点 `.drawer-head` 里的 `✕`，往 `.toc-row` 外层 div 上 `.click()` 不生效 | `document.elementFromPoint(x, y)` 一眼看出是谁挡的；写验收脚本时先断言 `!document.querySelector('.drawer')` 再量手势 |

## 阅读器（触摸与手势）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 在空白处/图片上按住一会儿再松手，什么都不发生（菜单不开、也没查词） | 长按计时器到点了，但没命中词，`lpFired` 仍是 false；`onEnd` 又被 `TAP_MS` 的时限挡住，于是两条路都不走 | 拆成 `lpArmed`（到点）与 `lpFired`（真选中），只有后者能吞掉点按——**长按没选中仍算一次点按**。见 ADR-43 |
| 图文页滑到一半页面弹回去，之后这次手势完全没反应 | 图片异步加载 → `setPageCount` → 手势 effect 重挂 → cleanup 把页面钉回原位、闭包里的 `active` 作废 | 手势 handler 一律读 ref（`turnGeomRef`/`nextRef`/`prevRef`/`turnRef`），effect 依赖只留 `[mode, current]`。门禁 `tap-hold.cjs` 的 H2 用受控图片复现 |
| 收起键盘或旋转后正文不再重排，书页比窗口高出一截 | `readViewport().keyboard` 取 `isEditableFocused()`；Android 收起键盘**不清 `activeElement`**，于是"键盘弹着别重排"的守卫永久成立 | 宽度变了就一定是旋转/分屏，一律重排；纯高度变化才当作键盘，并且**跳过要记账**，`focusout` 时补一次测量。门禁 `tap-hold.cjs` 的 H3 |
| 章节末尾追加的图片加载完了，页数却不涨 | `lastTextPage()` 认的是**最后一段文字**所在列，图片溢出到的空列不算页——这是防空白尾页的既有设计 | 测试里要让图片改变页数，把图放在文字**前面**；放到章末是测不出来的 |
| 滚动模式下点一下关掉词卡，卡片原地又弹出新的（查的还是手指底下那个词） | scroll 的 `click` 监听是 `routeTap` 的手抄本，少了"关卡片那一下花在卡片上"这条；它的 effect 依赖里没有 `lookupCard`，监听器里那份状态永远比现实旧一张卡 | 点击统一交给 `routeTap`；关卡片的那次点按由 `mouseup` 当场问 DOM `.dict-card` 记账，`click` 见到标记就直接返回。门禁 `scroll-tap.cjs` 的 S5 |
| 手机上切换到滚动模式后，点屏幕两侧半天开不出菜单 | 这是**刻意**的：滚动模式只有中间 1/3 开合工具条（滑动时点按常是尾巴，全屏弹菜单像 bug） | 别"修"成全屏可点；差异只允许存在于 `routeTap` 内部那一个谓词里 |
| 按 Home 切走或直接关掉后重开，阅读位置退回到上一次落库的那一页 | 落库是防抖的（分页 600ms、滚动 800ms），而手机**切到后台的瞬间就冻结 WebView**，计时器等不到 | 两个模式都补 `pagehide` + `visibilitychange`（仅 `hidden`）立刻写一次；写入读的是屏上位置，所以监听器里必须同步算，别 await 任何东西。门禁 `progress-hide.cjs` |
| 拖动翻页时页面停在半途，再拖也过不去（书页停在一半、页码消失、翻不动） | 章节翻页靠**交接**（`peekHandoffRef`）撑住：peek 盖住换章的那一瞬，只有"新章节已经进 DOM"的那次测量才会把它放下。如果目标章节的 `RenderChapter` 一直不回来（慢读、WebView 被冻结在请求中），就没有那次测量，交接永久成立——而 `beginDragTurn` 与 `turn()` 都以它为闸门，于是谁也动不了 | 交接带 leash：`HANDOFF_MS`（2.5s）没落地就当作没等来，把拖动、veil、交接一起放下并回调 `onChapterStalled`（标题/目录回到真正渲染着的那一章，丢弃那条意图）。另外"双指落下"会把 `active` 置 false，touchend 原本直接返回——现在会把手里的页放回原处。门禁 `pageturn-stall.cjs`（13 项，含"卡片永不回来"与双指两条）。见 ADR-62 |

## 听书

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 在线音色听了一会儿报「在线音色请求失败」，日志里是 `连接语音服务失败 … read tcp [240e:…]->[2620:1ec:33:1::10]:443: read: connection reset by peer` | 不是 token 过期：`Sec-MS-GEC` 每句现算（5 分钟一桶，`edge_token.go`），真被拒是 `expected handshake response status code 101 but got 403`。这是手机走 **IPv6** 到 `speech.platform.bing.com`：TCP 连上了、TLS hello 被重置（~200ms）。Go 的 Happy Eyeballs 只在**建连**阶段换族，连上了就不再退回 IPv4 | 所有出站连接都走 `netx`（`app/internal/netx`）：`DialContext` IPv4 优先、失败再退回原族，`Transport(insecure)` 共享。门禁 `netx_test.go`（v4 优先 / v6-only 仍能连 / 取消不空等）。别"简化"回裸 `http.Transport`——台式机没有 v6 路由，本地永远复现不出来 |
| 息屏听了一阵，**读到章末就断**，解锁时通知也没了、播放器像是自己停了 | 页面一次把**整章**塞进 `TextToSpeech` 的队列（息屏后唯一还活着的东西），但队列只装这一章。读完最后一句，`finished()` 的 `idle/drained` 发给了一个冻结的 WebView，没人接；90 秒后 `drainGrace` 撤焦点、停服务、撤通知 | 会话把**下一章**也预排进队列（`pushedByCid`，用 `cid:index` 认章），章节边界不再是终点；断句逻辑仍在页面（原生不需要知道分句规则）。门禁 `listen-chapter.cjs`（8 项）。见 ADR-64 |
| 来一通电话或导航播报一句，听书就结束了，挂断也不会自己续上 | `focusListener` 把 `AUDIOFOCUS_LOSS` 与 `LOSS_TRANSIENT` 一样处理，一律 `stopInternal` | 分流：`LOSS` 才结束会话；`LOSS_TRANSIENT` 暂停并记 `resumeOnFocus`，`GAIN` 回来从句首重读被打断那句（平台没有"从句中继续"）。暂停不再丢队列（`pause()`/`resume()`）。见 ADR-64 |
| 息屏时按通知栏的上一句/下一句没反应 | `dispatchCommand` 无条件 `evaluateJavascript` 转发给页面，而冻结的 WebView 不跑 JS | 原生保留"已交出的句子"镜像与游标（`submitted` / `cursor`），有队列就原生跳（`stop()` + 从新游标重新提交），没有（在线音色）才转发。跳完把 `status().sid` 更新，解锁时照样对得上 |
| 边听边手动翻页，正在读那句的高亮消失，**翻回那一页也不再出现**；关书后落在翻到的那页 | 跟随与上色是同一个开关：`pauseFollow()` 里 `setListenMarks([])`，而 `showListenSpan()` 开头 `if (!followRef.current) return`。进度则是页面的防抖写"当前页"，会话冻结时写不了，两个写者谁最后写谁赢 | 拆开：`pauseFollow` 只停跟随，再按"当前句是否在显示的那一页"重画（`paintListen` 本就按舞台过滤行框，不在那页自然没框）。进度改成**会话期间只有会话写**、语义是正在读那句（10 句/15 秒节流，暂停/跳句/换章/退出立即写）。门禁 `listen-band.cjs`（9 项）。见 ADR-64 |
| 换章时整章被读**第二遍** | 会话拿 `current` 当"这堆文字属于哪一章"，而章节 id 在选中时就变了、文档要等一次 `RenderChapter`；中间那一帧把旧章的句子登记到新章名下，等真文档到了又被当成"读者自己跳的章"，队列清掉重排 | 传给会话的是 `htmlChapterRef.current`（DOM 里那份文档的章）。改前 `listen-chapter.cjs` 的"整章不被排第二遍"红（1 → 2） |
| 听书时手指碰一下就弹单词卡，压久一点划词工具条浮上来盖住听书栏 | 点击路由（`routeTap`）与长按选词都不看会话状态；而划词是**程序化**的（`selectWord()` 自己 `Selection.addRange()`），所以 `user-select: none` 拦不住它 | 会话期间闸门在代码里：`routeTap` 顶部直接返回（只留翻页），`hitWord` 听书时返回 null；CSS `.reader.listening` 只兜底原生菜单。出口是 ✕（退听书）与硬件返回（先退听书、再退书）。门禁 `listen-quiet.cjs`（11 项，Q0/Q7 是对照组）。见 ADR-65 |
| 黑屏听久了，句子之间的停顿越来越长；日志里 `edge slow` 从 1.5s 涨到 9–14s，偶尔夹一条 `dial tcp: lookup speech.platform.bing.com: no such host` | 每句都新拨一条 WebSocket（`websocket.Dial` + `CloseNow`）：DNS、TCP、TLS、upgrade 每句重付一遍。暖网络下这就是 `edge slow` 里那条恒定的 ~1.5s 地板（阈值恰好 1500ms，于是每条都刚好越过）；息屏后预取窗口一次并发四拨，把睡着的射频连着唤醒四次，单拨退化成 9–14s，DNS 没醒时报 `no such host` | 端点支持一条连接连读多个回合，改成租借式小连接池（`edgeLease` / `edgeReturn`，最多 3 条闲置、4 分钟退休、失败只重拨一次）。门禁 `tts_test.go` 的 `TestTtsEdgeReusesConnection`（3 句 = 1 次握手）、`TestTtsEdgeRedialsAfterTheEndpointHungUp`、`TestTtsEdgeConcurrentSentences`。见 ADR-66 |
| 黑屏听十几分钟后彻底停住，之后再也不动；日志里那段时间**一行都没有**（不是取音失败，是什么都没写），一解锁立刻接着读 | 页面被冻结了，不是网络。WebView 息屏即冻结，冻结的页面不会去要下一句；前台服务和 `PARTIAL_WAKE_LOCK` 只保进程，管不到页面。两处放大器：唤醒锁 `acquire(10min)` 靠 `speak()`/`startSession()` 续期，而在线音色的声音走页面 `<audio>`，**从不调 `speak()`**，于是锁在开头十分钟后自动失效，CPU 可以挂起（设备日志 2026-11-17 07:39 开始朗读 → 07:59:52 最后一行 → 08:14:40 解锁后第一行，中间 14 分 48 秒全空）；同一本书插着 USB 复测 18 分钟日志一直增长，说明分界线是电源状态 | 1) 听书期间持有 `FLAG_KEEP_SCREEN_ON`（原生 `EpubMakerNative.setKeepAwake`，前端在 `playing` 时为真、暂停/退出/离开页面时释放），默认开、设置里可关（放口袋里听、或插电听时关掉省电）；2) 唤醒锁改成会话期间每 10 秒续期（`watchdogTick`），在线音色也因此不再十分钟后失效。门禁 `listen-awake.cjs`（6 项：开→开→放→收，无重复调用；开关关掉时一次都不调）。见 ADR-68 |
| 黑屏听着好好的，忽然整段静音一到两分钟，之后自己恢复，退出时的统计看不出问题（`静默` 一直 2ms） | 换章那一刻四个预取同时取音，而池里的连接**一起**过了 4 分钟退休线：四个并发同时关闭重拨。息屏下 2 个 `no such host`（13/47ms）、1 个连上后 8.2s 才 `connection reset by peer`、1 个干脆没人应声——旧代码对最后这类只等整句的 45s 预算（设备日志 2026-11-16 07:48:43→07:50:02 就是这条时间线，中间静音 80 秒）。等待发生在取音预取里，被掩盖时统计完全正常 | 首帧超时 `edgeFirstFrame`（2.5s）：一回合连 `turn.start` 都收不到就作废这条连接、重拨一次；整句预算从 45s 收到 20s。门禁 `TestTtsEdgeGivesUpOnASilentTurn`（静默端点 5.0s 放弃 = 租借 + 重拨各 2.5s，改前 45.0s）。见 ADR-67 |
| 读到某个只剩标点的“句子”（单独的顿号、行尾“。”再来一个“、”或“，”）就卡死：在线音色重试三次报请求失败，系统引擎则无声停住、高亮再不动 | 断句在“终止符之后第一个既非终止符也非收尾引号”的字符处**先切后放**，于是行尾第二个标记自己成了一句（`、` / `，`）。这种句子没有可读的字：在线音色返回不了音频，原生引擎既不报 `start` 也不报 `done` | 分句收尾把“没有一个可读字符”的 span 并进前一句（章首则并进后一句），一个字都不丢、偏移照旧覆盖它。门禁 `listen-punct.cjs`（6 项，含“每个字符都被读到”与对照组“顿号在句中不切”） |
| 网络抖一下（同一句连失两次）就整场停，或读完发现少了一句 | 以前"连续两次取音失败就放弃"，且失败的那句被 `shift()` 丢掉：一次两秒的抖动 = 听书结束，丢的句子还不会补 | 同句原地重试，最多三次，间隔 400ms / 800ms；第三次仍失败才停并提示一次。门禁 `listen-retry.cjs`（8 项，含"重试的是同一句"与"没提示"） |
| 息屏听了一阵再解锁，页面还停在息屏那一页，退出后重进记录的也是那一页 | 息屏就是切后台，WebView 会被冻结（见上面 `progress-hide` 那条）：`start` 事件进不来，而队列在 Java 里、声音照读，于是 `index` 和页面一起冻在息屏那一刻。真机实测：09:44:30 息屏停在 101 页，09:46:03 解锁时声音已到第 873 句，JS 只听到第 860 句 | 唤醒时向桥要真相（`status().sid` / `speaking`）：采纳那句、把页带过去（顺带落进度），队列已读空就标成暂停而不是假装在播。门禁 `listen-resume.cjs`（9 项）。**只有系统引擎会这样**：在线音色的声音由页面里的 `<audio>` 输出，WebView 不进入 frozen —— 实测两次（息屏 150 秒 877→910 句、**断开调试连接后**再息屏 120 秒 893→915 句，页码各前进 3 页，零失败），所以那份证人只对系统引擎有意义，取音泵不必整个搬走（搬进原生的是**游标与队列**，见 ADR-64）。代价是息屏后取音会变慢（单句 20–45 秒，省电限制网络；其中每句一次握手的部分见 ADR-66，剩下的来自射频休眠），要稳就用系统引擎。**自测注意**：亮屏但停在锁屏时 `document.visibilityState` 仍是 `hidden`，对账不会跑，读到的是息屏前的旧数字（`dumpsys window \| grep isKeyguardShowing` 确认），先解锁再看 |

## 数据与解析

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 解析 OPF 报"缺少 package 元素" | `epub/xml.go` 的树是命名空间剥离树，`find/findAll` 是**递归**的 | 按 fast-xml-parser 语义用 `root.Find("package")`；保持 `parseXMLTree` 的 `#root` 包裹 |
| `regexp: invalid escape sequence: \2` | Go 的 RE2 不支持反向引用 | `html.go` 的 `urlAttrRe` 把闭合引号也捕获成独立分组，代码里用 `q1==q2` 校验 |
| 拆分后每卷封面都一样 | `BuildExportInput` 没读 `part.coverHref` | 拆分时把每卷 coverHref 透传给导出 |
| 拆分页左右两栏一起滚 | Grid 行高按内容撑开、页面高度不确定 | flex 分栏 + `min-height:0` + `overflow-y:auto`，页面高度用确定值（如 `calc(100vh - 56px)`） |
| 单独 `-run` 某个 db 测试后，真实书架里多出 `a`/`b`/`next` | `config.Get()` 是进程单例，路径在**第一次**调用时就定死了，之后的 `t.Setenv` 是空操作 | 用 `db` 包的 `isolateHome(t)`（`Close` + `config.Load(true)` + cleanup 恢复并重读），不要裸 `t.Setenv` |
| 锁守卫的测试绿了，但书名/阅读进度其实被改了 | `UpdateBook` 先写库、最后调 `GetBook` 拿返回值才报 `ErrShelfLocked`——返回对的错误 ≠ 什么都没做 | 断言副作用本身：`assertShelfUntouched` 逐项核对，别只看 `errors.Is` |
| 导入报"文件超出导入限制"，但这本书明明不大 | `epub` 的三条上限（20000 个文件 / 单文件 64 MB / 解压总量 1 GiB）里被撞到了一条；`maxUploadSizeMb` 管的是**压缩包本身**，两者不同 | 先看错误后半句是哪一个数（条数 / 单文件 / 总量）。真需要放宽就改 `epub.Max*`，别只调 `maxUploadSizeMb`——那个数改多大都救不了 zip bomb |
| 导入失败后 `books/` 下多了一个查不到书的目录 | 以前 DB 事务失败不清理 | 已改成 `committed` defer 清理（ADR-53）。**若仍出现**，说明失败点发生在 `bookID` 生成之前，或者进程被硬杀——`ListTrash` 会把这种目录显示成"原记录已删除" |

## 词库与生词本

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 释义显示成一串 `\n` | ECDICT 把多行释义存成**字面量 `\n`**（反斜杠+n），不是真换行 | 导入时 `dict.unescape()`，已内置 |
| `'hood` 这类词查不到 | 查询归一化会剥掉前导标点，而词库里有带标点的词条 | 匹配键同时试 `keyOf(raw)` 与 `Normalize(raw)`，别只归一化一种 |
| 变形词只显示"xx的过去式" | ECDICT 每个变形**都是独立词条**，其释义只是交叉引用；但 `running` 这类又有实义 | 不用还原结果覆盖本体：`Result.Base` 同时返回原型，前端并排显示 |
| 导入新词库后仍是旧数据 | 词库句柄被缓存 | 重新导入前必须 `closeDict()`，已内置在 `DictImportCSV` |

其他与词库有关的设计原因见 `docs/decisions.md`。


## AI（BYOK / 本地模型）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `AI 请求失败：Post "…": context deadline exceeded` | **不是上下文窗口爆了**。`context` 是 Go 的请求超时（`context.Context`），当时所有请求统一 15 秒；本地模型冷启动加载权重就可能超过它。日志里 `ms: 15043` 与 15s 严丝合缝 | 已按地址分流：本地 / 内网 / `.local` 120s，云端 15s，错误也翻成「AI 请求超时」。仍慢就在电脑上 `ollama run <模型>` 预热，或换更小的模型；看 `ollama ps` 的 `PROCESSOR` 是不是 100% CPU |
| 手机 `ping` 不通家里跑 Ollama 的电脑，以为服务连不上 | Windows 防火墙默认丢弃 ICMP，11434 的 TCP 照样通。2026-11-04 实测 `adb shell ping 192.168.1.155` 100% 丢包，同一台机的「测试连接」15.2 秒成功 | 判断可达性用真正的 HTTP：App 里的「测试连接」，或 `curl http://<ip>:11434/v1/models`。`ping` 的结果不作数 |
| 手机连 Ollama 报「上下文超限」/ 400 `maximum context length is 4096 tokens` | Ollama 服务端默认 `num_ctx=4096`，而 App 发出的正文 / 历史比它大。App 侧设置里的「上下文长度」**只用于裁剪，不下发**（`/v1/chat/completions` 没有这个字段，兼容层会忽略 `num_ctx`） | **两边都要设**：① App 的接口设置里把「上下文长度」填成服务端的实际值（Ollama 默认填 4096）；② 服务端设用户环境变量 `OLLAMA_CONTEXT_LENGTH=16384` 或 Modelfile `PARAMETER num_ctx 16384`，**完全退出并重启 Ollama**，用 `ollama ps` 的 `CONTEXT` 列确认。显存不够往 8192 退。详见 ADR-57 |
| 设了 `OLLAMA_CONTEXT_LENGTH` 但 `ollama ps` 的 CONTEXT 还是 4096 | 只设了当前终端 / 进程的环境变量，或只关了窗口没退出托盘进程 | 设**用户级**环境变量并完全退出 Ollama 再启动；`ollama ps` 的 `CONTEXT` 是唯一判据 |
| 设置页改了「上下文长度」，服务端行为没变 | 设计如此：这个数从不下发，只决定 App 少发多少正文、裁掉多少旧对话、`max_tokens` 给多大 | 要改服务端窗口去 Ollama 侧设；App 里的值只是让两边对上 |
| 章节导读 / 长对话在本地小模型上失败，云端正常 | 旧实现固定发 6000 字正文、整条历史原样回放，且 `max_tokens=4096` 几乎占满 4K 窗口 | 已改为按窗口裁剪（导读 6000 字成本上限 + token 窗口上限双限；对话丢最旧的整对轮次，system 与最后一问保留）。日志里看 `裁剪对话历史` / `promptChars`；仍不行把「上下文长度」调小或调大服务端窗口 |
| 提示「消息过长，超出当前配置的上下文长度」 | 连 system 提示词加这一问都放不进配置的窗口，继续发只会换来一个看不懂的 400 | 缩短消息，或把接口设置里的「上下文长度」改成模型实际值。该次提问与新建的空对话已回滚，直接重试即可 |
