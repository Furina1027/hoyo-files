> 本项目基于原项目 [orilights/hoyo-files](https://github.com/orilights/hoyo-files) 二次开发，在此致谢。

<div align="center">  
  <h1>Hoyo Files</h1>  
  <p>米哈游游戏资源浏览器 · USM 过场动画在线播放与导出</p>  
</div>

![界面截图](docs/screenshot.png)

---

## ⭐ 四款游戏历史 USM 视频密钥覆盖

统计口径：各游戏 `pkg_version/usm/{game}_history.json` 中**出现过的全部** USM 文件名  
（含已被新版本从游戏目录删除的文件），与 `{game}_keys.json` 逐一比对。

| 游戏         | 最新版本   | 视频总数     | 已有密钥     | 密钥覆盖      |
| ---------- | ------ | -------- | -------- | --------- |
| 原神         | 7.3.0  | 392      | 390      | 99.5%     |
| 崩坏：星穹铁道    | 4.8.0  | 1327     | 1319     | 99.4%     |
| 绝区零        | 3.4.0  | 2726     | 2726     | 100%      |
| 星布谷地       | 1.0.0  | 116      | 116      | 100%      |
| **合计**     | —      | **4561** | **4551** | **99.8%** |

### 尚缺密钥的文件（共 10 个）


**原神（2 个）**

| 文件名                          | 可下载版本 | 大小       |
| ---------------------------- | ----- | -------- |
| `Cs_Natlan_EQ4025722_NSX_Boy`  | 7.3.0 | 214.4 MB |
| `Cs_Natlan_EQ4025722_NSX_Girl` | 7.3.0 | 211.3 MB |

**崩坏：星穹铁道（8 个）**

| 文件名                        | 可下载版本 | 大小      |
| -------------------------- | ----- | ------- |
| `CS_Activity_FateRin_CN_f` | 4.4.0 | 39.4 MB |
| `CS_Activity_FateRin_CN_m` | 4.4.0 | 39.5 MB |
| `CS_Activity_FateRin_EN_f` | 4.4.0 | 38.3 MB |
| `CS_Activity_FateRin_EN_m` | 4.4.0 | 39.4 MB |
| `CS_Activity_FateRin_JP_f` | 4.4.0 | 39.4 MB |
| `CS_Activity_FateRin_JP_m` | 4.4.0 | 39.5 MB |
| `CS_Activity_FateRin_KR_f` | 4.4.0 | 38.3 MB |
| `CS_Activity_FateRin_KR_m` | 4.4.0 | 39.5 MB |

---

## 项目说明

米哈游相关游戏资源包与文件列表查看工具，同时是一个 **USM 过场视频的在线播放/导出前端**。

- 数据来源：官方 CDN 的版本清单 + chunk 索引，可离线镜像到本地 `pkg_version/`
- 视频播放：浏览器端 wasm / 服务器端 Node 双路径，支持 VP9（WebM 流式）、H.264（MP4/MKV）与 MPEG-1（ffmpeg 转码 MP4）
- AES-128-CTR：原神/崩坏：星穹铁道/绝区零支持，key 为 32 位 hex，nonce 逐文件从 USM 的 `VIDEO_HDRINFO` 现读，播放与导出由服务器解密
  - 原神 7.1+：VP9 + HCA 四语言音轨
  - 崩铁 4.5+：H.264 + HCA（`ChapLoop05` 等部分文件无音轨）
  - 绝区零 3.3：VP9，USM 内无音轨
- 反馈式 XOR 掩码：星布谷地为 56-bit key=0 掩码（key=0 仍加密），MPEG-1 99 / VP9 16 / H.264 1；音频为 ADX，多数为占位静音
- 密钥库：内置四款游戏视频密钥，随仓库分发

## 支持游戏

| 游戏         | 文件列表      | USM 播放 | USM 导出                 |
| ---------- | --------- | ------ | ---------------------- |
| 原神         | ✅         | ✅      | ✅ MKV（含 HCA 音轨）        |
| 崩坏：星穹铁道    | ✅（不支持语音包） | ✅      | ✅ H.264→MP4 / VP9→WebM |
| 绝区零        | ✅         | ✅      | ✅ WebM（USM 内无音轨；3.3 AES 已支持） |
| 星布谷地       | ✅（仅 Chunk；清单由 manifest 合成） | ✅（MPEG-1→MP4 / VP9→WebM / H.264→MP4） | ✅ MP4/WebM（真实音轨仅 `test_download`） |
| 崩坏3        | ⚠️ 历史数据不全 | —      | —                      |

## 功能列表

- **文件列表**：按版本查看压缩包（游戏包 / 语音包 / 增量包）、完整文件清单、Chunk 信息
- **版本对比**：任选两版本做文件级 diff，统计新增 / 变更 / 删除与体积增减
- **预下载**：查看预下载差异包，支持按目录浏览与单文件 / 批量下载
- 服务端预下载结果按游戏、目标版本及构建 ID 分目录存放，避免不同版本任务相互覆盖。
- **USM 文件历史**：记录全部过场视频的版本变更，标注可否播放
- **在线播放**：自动探测格式，VP9 / H.264 / MPEG-1 分别走对应解码通路；原神/崩铁/绝区零支持四条语言音轨，星布谷地为单 ADX 轨（多数为静音）
- **视频导出**：VP9 → MKV / WebM，H.264 → MKV / MP4，MPEG-1 → MP4；星布谷地 `test_download_enc` 的真实 ADX 会封装为 AAC，静音轨自动跳过
- **一键刷新**：从官方接口更新版本清单、chunk 快照、预下载差异与 USM 历史
- **密钥库**：覆盖掩码（含 `{ mask }` 零值掩码）与 AES-128-CTR 两种加密，支持同名不同内容视频的按路径区分

## 快速开始

### 环境要求

- Node.js 24+ 与 pnpm
- ffmpeg（VP9 WebM/MKV 封装、原神 7.1 VP9 与星布谷地 MPEG-1→MP4 转码需要）

### 启动

```cmd
pnpm install        :: 首次使用
双击 start.cmd      :: 启动数据服务器 (8787) + 前端 (8600)
```

完成后访问 **http://127.0.0.1:8600**。停止服务双击 `stop.cmd`。

启动脚本自动配置本地数据源，并记录本次启动的进程。端口被其他程序占用时会提示错误；停止脚本只关闭本项目记录的进程。生产静态部署时请通过环境变量设置 `VITE_API_BASE`。

运行日志：根目录 `server.log` / `server.err.log` / `web.log`。

### 数据目录

数据仓库在仓库根目录的 `pkg_version/`（版本构建快照、USM 历史与密钥），
由数据服务器静态托管。修改位置见 `server/server.mjs` 的 `--data` 参数。

`pkg_version/chunk/*.index.json` 是运行时根据构建快照和 manifest 生成的可重建缓存，不随仓库提交；首次使用对应版本的 chunk 下载时会按需生成。

数据服务器默认只监听 `127.0.0.1:8787`，不对外网卡开放（因为它可经 `game_dir` 参数  
读取本机游戏文件）。如需局域网访问，请显式指定监听地址及允许访问的主机名，例如 `--host 0.0.0.0 --allow-host 192.168.1.10`。多个允许主机名可用逗号分隔。

### 密钥库结构

`pkg_version/usm/` 下与密钥相关的文件：

| 文件                    | 说明                                                        |
| --------------------- | --------------------------------------------------------- |
| `{game}_keys.json`    | 主密钥库：**纯文件名（去 `.usm`）→ key**；旧版为 16 位 mask 字符串；原神 7.1+ 为 `{ aes, audio }` 对象，绝区零 3.3 为 `{ aes }` 对象，星布谷地为 `{ mask }` 对象（key=0 仍按掩码解密）；全零字符串 = 明文 |
| `{game}_keys_by_path.json` | **按路径的覆盖表**（可选）：相对视频根且去 `.usm` 的路径 → key                   |
| `{game}_keys_versions.json` | **历史版本密钥**（可选）：文件名 → 生效版本 → key，用于历史资源的播放和导出 |
| `{game}_history.json` | USM 历史：按**完整路径**记录各版本状态与 md5/size                          |

> ⚠️ 星布谷地 `hyg_keys.json` 的 116 条值必须写成对象 `{ "mask": "0000000000000000" }`。  
> 写成字符串 `"0000000000000000"` 会被按「全零 = 明文」处理，播放/导出会得到花屏。

取 key 的顺序是 **按路径（覆盖表）→ 按历史资源版本 → 按文件名（主库）**。绝区零存在**同名但内容
不同**的视频（`Transfer/HollowLoading/*` 与 `Yorozuya/*` 等成套的装载视频、`Procedure/*` 与
`Activity|C777_EP*` 等），官方给它们下发的是**不同**的 vk，只按文件名存一把必然张冠李戴 ——
即"库里有 key、前端也显示可播放，但解出来是错误的另一个视频"。覆盖表只收录
「路径专属 key ≠ 主库那把」的条目（绝区零约 50 条），官方 `FEJENOLPLMC=0`（未下发 vk）的条目
一律不收，以免把已破解出的真 key 覆盖成"明文"。

本地文件定位同理：按请求路径在视频根内**精确命中**，同名文件不再互相串门；
**热更目录 `Persistent` 仍然优先于 `StreamingAssets`**，只是"根内"改为优先精确路径。

### 游戏目录

USM 播放、导出和格式探测会检查本地视频的完整相对路径及所选历史版本记录中的 MD5、大小。本地文件不匹配时，自动回退至直链或 Chunk 组装；路径中已有目录信息时，不会使用其他目录的同名文件。

游戏根目录按以下优先级确定（由高到低）：

1. 网站「设置 → 数据管理」里填写的路径（存在浏览器 localStorage，仅本机本浏览器生效）
2. 环境变量 `HK4E_GAME_DIR` / `HSR_GAME_DIR` / `NAP_GAME_DIR` / `HYG_GAME_DIR`
3. `server/server.mjs` 中 `GAME_DIRS` 的默认值

> 路径要填 **含 `*_Data` 文件夹的那一层**，例如 `D:/Games/ZenlessZoneZero Game`、`D:/Games/PetitPlanet Game`。  
> 填成 `.../ZenlessZoneZero_Data` 会找不到文件而静默回退到 CDN。

### 数据更新

数据仓库（`pkg_version/`）随仓库分发，已包含各游戏当前版本的完整清单与密钥，**不依赖任何上游数据仓库**。  
游戏更新后，在网站「设置 → 数据管理」点对应游戏的「刷新」即可完成全部数据更新，无需命令行：

1. `getGameBranches` → 当前版本 + 预下载分支（`package_id` / `password` / `tag`）；
2. `getGamePackages` → 直链安装包（完整包分卷、语音包、增量包、`res_list_url`）；星布谷地官方返回空数组，只走 Sophon chunk；
3. `getPatchBuild` → 预下载差异包（预下载页用）；
4. `getBuild`（main / predownload）→ 版本 chunk 快照 + 从 chunk 下载 `pkg_version` 等清单文件；
5. 写入 `{game}_versions.json` 版本条目（chunk 凭据 + 直链安装包），预下载版本与正式版完全同构；
6. 同步更新 `usm/{game}_history.json`。

> 星布谷地的 manifest 没有 `pkg_version` 自引用文件，第 4 步会从 manifest 文件条目合成
> `pkg_version` + 四个 `Audio_*_pkg_version`（`GAMES.hyg.synthesize_lists=true`）。

> 预下载版本在发布前就拥有和正式版一样的版本条目、文件清单、Chunk 快照和直链安装包；  
> 发布日官方把预下载分支移到 `main` 后，再刷新一次即可（build 未变则复用本地数据，只更新分支凭据）。

### 设置 → 数据管理

本地运行时，网站「设置 → 数据管理」面板可直接维护数据仓库（`pkg_version/`）：

| 功能     | 说明                                                                                       |
| ------ | ---------------------------------------------------------------------------------------- |
| 数据状态   | 显示每个游戏的版本数、最新版本与预下载版本                                                                    |
| 刷新     | 调用官方接口更新版本清单、chunk 快照、直链安装包与预下载差异数据；预下载版本会作为完整版本写入，并同步 USM 历史                                          |
| 游戏安装路径 | 填游戏根目录（含 `*_Data` 那一层），可点「浏览」调出系统文件夹选择框。预下载「修改文件」增量补丁需要读取游戏原文件；USM 播放/导出/格式探测也会优先用它读本地视频 |
| 刷新状态   | 重新读取本地数据仓库状态                                                                             |

「浏览」按钮由本地数据服务器调用系统对话框实现，仅在 Windows + 本地服务器下可用；  
纯静态部署时该按钮会提示不可用，路径仍可手动填写（但静态部署下 USM 只能走 CDN/chunk）。

「预下载」页面另提供差异包的浏览与下载；纯静态部署没有本地数据服务器，该面板不可用。

## 项目结构

```
├─ src/                  前端（Vue3 + Vite + Pinia + Tailwind）
│  ├─ views/             UsmHistory / FileList / VersionDiff / Predownload ...
│  ├─ utils/             usm_demux / h264mux / mkvmux / adx_decoder（前后端共用）
│  └─ constants/core.ts  GameList 游戏配置
├─ server/               数据服务器（Node，零依赖）
│  ├─ server.mjs         HTTP 服务：静态托管 + /api/usm-* 端点
│  └─ refresh.mjs        版本刷新 / chunk 组装 / USM 播放与导出
├─ pkg_version/          数据仓库（版本清单 / chunk / USM 历史与密钥）
├─ start.cmd / stop.cmd  一键启动 / 停止
└─ scripts/              辅助脚本与测试（test_*.mjs）
```

## 测试

- `pnpm test`：纯 Node 单元/契约测试，不依赖本机游戏目录或浏览器，覆盖后端接口/安全、前端缓存与工具函数、以及 USM 播放器（`useUsmPlayer` 三条播放通路、密钥派生、回退、音频状态收敛、重试与资源释放）。
- `pnpm test:usm`：真实浏览器（无头 Chrome/Edge，CDP 驱动）USM 端到端播放矩阵测试。自动盘点本机游戏目录中可用的 USM，覆盖所有实际存在的「游戏 × 视频格式（VP9/H.264/MPEG-1）× 密钥形态」组合、已知锚点样本，以及强制 `/api/usm-webm` 失败后回退 wasm 流式播放的用例。
  - 8787 数据服务与 8600 vite 服务已在运行时直接复用；未运行时自动拉起，测试结束只关闭自己拉起的进程。
  - 游戏根目录默认与 `server/server.mjs` 一致，可用环境变量 `HK4E_GAME_DIR` / `HSR_GAME_DIR` / `NAP_GAME_DIR` / `HYG_GAME_DIR` 或 `--game-dir <game>=<dir>` 覆盖；浏览器路径可用 `CHROME_PATH` 或 `--chrome=<path>` 指定。
  - 常用选项：`--filter=<子串>`（只跑部分用例）、`--no-start`（禁止自动拉起服务）、`--headed`（显示浏览器窗口）、`--report=<file>`（指定 JSON 报告路径，默认写到系统临时目录）。

## 常见问题

**播放按钮不显示？**  
说明该文件在当前版本密钥库中无对应 key。检查 `pkg_version/usm/{game}_keys.json`  
是否为合法 JSON，以及文件名（不含 `.usm`）是否在库中。

**播放失败 / 黑屏？**  
多为本地游戏文件版本与密钥不匹配（游戏热更后密钥可能变化）。可在「设置 → 数据管理」  
点一次「刷新」更新数据，并确认游戏安装路径填的是含 `*_Data` 的那一层。

**星布谷地显示可播放但画面花屏 / 只有声音没有画面？**  
检查 `pkg_version/usm/hyg_keys.json` 的值是否为对象 `{ "mask": "0000000000000000" }`。  
写成字符串 `"0000000000000000"` 会被当成明文；另外它的 H.264 依赖 USM `@UTF` 帧率，刷新到最新数据后再试。

**端口被占用（EACCES: permission denied）？**  
Windows 保留端口范围所致。查看排除范围：  
`netsh interface ipv4 show excludedportrange protocol=tcp`，改用其他端口即可。

**想新增游戏？**  
前端 `src/constants/core.ts` 的 `GameList` 与 `server/refresh.mjs` 的 `GAMES`  
各加一条，然后在网站「设置 → 数据管理」点一次刷新。

> 若官方只提供 Sophon 分块、manifest 里没有 `pkg_version` 自引用文件（如星布谷地），  
> 在 `GAMES` 条目里加 `synthesize_lists: true`，刷新时会从 manifest 自动合成文件清单；  
> 新游戏只有单个版本时，USM 历史会自动按「全部新增」初始化，不会因缺少上一版本报错。

## Credits

USM 视频密钥库参考了以下项目的工作，在此致谢：

- 原神 — [ToaHartor/GI-cutscenes](https://github.com/ToaHartor/GI-cutscenes)；  
  密钥提取使用的已知明文攻击工具为 [anon658264test7294/usmcrack](https://github.com/anon658264test7294/usmcrack)（MIT）
- 崩坏：星穹铁道 — [im-remi/HSRGlobalMetadata](https://github.com/im-remi/HSRGlobalMetadata)，据此进行逆向
- 绝区零 — [dimbreath/ZenlessData](https://git.mero.moe/dimbreath/ZenlessData) 的数据
- 星布谷地 — 配套 `HYG-cutscenes` 的容器/掩码分析与导出实现（与 usmcrack / PyCriUsm 同源算法）

## 免责声明

本项目仅用于技术研究与学习交流。所有游戏资源版权归米哈游所有，  
请勿将解密内容用于商业用途或二次分发。
