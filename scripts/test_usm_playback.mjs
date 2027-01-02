/**
 * USM 真实浏览器端到端播放矩阵测试（本机有游戏文件时运行）
 *
 * 运行：pnpm test:usm
 * 依赖：本机至少一个游戏的 USM 目录（可用 HK4E_GAME_DIR / HSR_GAME_DIR / NAP_GAME_DIR / HYG_GAME_DIR 指定），
 *       Chrome / Edge（可用 CHROME_PATH 或 --chrome= 指定），服务端 ffmpeg（usm-webm / usm-mp4 转封装）。
 *       8787 数据服务与 8600 vite 服务若未运行会自动拉起（结束时只关闭本脚本拉起的进程），已在运行的直接复用。
 *
 * 覆盖策略：
 * 1. 固定锚点样本（若本机存在）——覆盖历次验证过的 游戏×格式×密钥形态 代表文件；
 * 2. 动态组合补齐——盘点本机 USM ∩ USM 历史 ∩ 密钥库，抽样经 /api/usm-detect 确认真实格式后，
 *    为所有尚未被锚点覆盖的 `game|format|keyMode` 组合各补 1 个代表样本；
 * 3. wasm 流式回退——对 hk4e、nap 各强制 /api/usm-webm 失败一次，验证自动回退 wasm 流式播放。
 *
 * 严格断言：视频真实出帧并推进、主端点与回退端点符合预期、音频状态绝不卡在「加载音频中.../四音轨加载中...」、
 * 无 @SFA 的常规路径收敛为「未找到可用音轨」、Esc 只关播放器不误关详情面板、运行期异常为 0。
 *
 * 常用参数：
 *   --api=http://127.0.0.1:8787   数据服务地址（环境变量 USM_TEST_API）
 *   --web=http://127.0.0.1:8600   前端地址（环境变量 USM_TEST_WEB）
 *   --chrome=<path>               浏览器路径（环境变量 CHROME_PATH）
 *   --filter=<子串>[,子串2]       只跑 id 匹配的用例
 *   --game-dir hk4e=D:\Games\GI   覆盖某游戏安装根目录（可重复）
 *   --no-start                    不自动拉起服务（要求服务已在运行）
 *   --headed                      显示浏览器窗口（默认无头）
 *   --timeout=<ms>                单用例播放超时（默认 90000）
 *   --report=<file>               JSON 报告路径（默认系统临时目录 hoyo-files-usm-e2e/last-report.json）
 */
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { parseUsmChunks } from '../src/utils/usm_demux.ts'
import {
  ensureServices,
  findBrowserExecutable,
  getFreePort,
  inventoryLocalUsm,
  launchBrowser,
  mediaQuery,
  resolveGameRoots,
  sleep,
} from './testing/usmE2eSupport.mjs'

function parseArgs(argv) {
  const opts = {
    api: process.env.USM_TEST_API || 'http://127.0.0.1:8787',
    web: process.env.USM_TEST_WEB || 'http://127.0.0.1:8600',
    chrome: process.env.CHROME_PATH || null,
    filters: [],
    gameDirs: {},
    allowStart: true,
    headless: true,
    timeoutMs: 90000,
    report: path.join(os.tmpdir(), 'hoyo-files-usm-e2e', 'last-report.json'),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const [flag, inlineVal] = arg.startsWith('--') ? arg.slice(2).split(/=(.*)/s).filter((_, idx) => idx < 2) : [null, null]
    const take = () => (inlineVal !== undefined && inlineVal !== '' ? inlineVal : argv[++i])
    switch (flag) {
      case 'api':
        opts.api = take().replace(/\/$/, '')
        break
      case 'web':
        opts.web = take().replace(/\/$/, '')
        break
      case 'chrome':
        opts.chrome = take()
        break
      case 'filter':
        opts.filters.push(...take().split(',').filter(Boolean))
        break
      case 'game-dir': {
        const kv = take()
        const eq = kv.indexOf('=')
        if (eq > 0)
          opts.gameDirs[kv.slice(0, eq).trim()] = kv.slice(eq + 1).trim()
        break
      }
      case 'no-start':
        opts.allowStart = false
        break
      case 'headed':
        opts.headless = false
        break
      case 'timeout':
        opts.timeoutMs = Number(take()) || 90000
        break
      case 'report':
        opts.report = path.resolve(take())
        break
      case 'help':
        console.log('Usage: node --experimental-strip-types scripts/test_usm_playback.mjs [--api=...] [--web=...] [--chrome=...] [--filter=...] [--no-start] [--headed]')
        process.exit(0)
        break
      default:
        if (arg.startsWith('--'))
          throw new Error(`未知参数: ${arg}`)
    }
  }
  return opts
}

/** 历次人工/端到端验证过的锚点样本；minChannels 为该文件实测应有的最少语言通道数（用于防音轨丢失回归） */
const ANCHOR_SPECS = [
  { id: 'hk4e-vp9-mask-small', game: 'hk4e', filename: 'Cs_ShieldingResources_02.usm', entryVersion: '2.6.0', minChannels: 1 },
  { id: 'hk4e-vp9-mask-story', game: 'hk4e', filename: 'Cs_Sumeru_AQ302009_MOTM.usm', entryVersion: '3.1.0', minChannels: 1 },
  { id: 'hk4e-vp9-aes-audio', game: 'hk4e', filename: 'Cs_ZD_AQ70370505_AOP.usm', entryVersion: '7.3.0', minChannels: 1 },
  { id: 'hkrpg-mpeg1-plain', game: 'hkrpg', filename: 'Chap04_WSW_fisheye_30fps.usm', entryVersion: '3.7.0' },
  { id: 'hkrpg-h264-plain', game: 'hkrpg', filename: 'Activity_TeamTowers_Player_101.usm', entryVersion: '4.8.0' },
  { id: 'hkrpg-mpeg1-aes-audio', game: 'hkrpg', filename: 'Chap05_TV_Video_Story480Act640.usm', entryVersion: '4.8.0' },
  { id: 'hkrpg-vp9-mask', game: 'hkrpg', filename: 'CS_Chap01_Act222.usm', entryVersion: '1.4.0', minChannels: 1 },
  { id: 'hkrpg-h264-aes-audio', game: 'hkrpg', filename: 'CS_ChapLoop05_Act0650.usm', entryVersion: '4.7.0' },
  { id: 'hkrpg-vp9-plain', game: 'hkrpg', filename: 'CS_Chap02_Act3010.usm', entryVersion: '2.0.0' },
  { id: 'hkrpg-h264-mask-story', game: 'hkrpg', filename: 'CS_Chap04_Act3060.usm', entryVersion: '3.4.0', minChannels: 1 },
  { id: 'hkrpg-h264-mask-2', game: 'hkrpg', filename: 'CS_Chap05_Act200_f.usm', entryVersion: '4.1.0', minChannels: 1 },
  { id: 'nap-vp9-aes', game: 'nap', filename: 'BranchingStories_Start.usm', entryVersion: '3.4.0' },
  { id: 'nap-vp9-mask', game: 'nap', filename: 'SkyscraperDayThunderstorm.usm', entryVersion: '2.2.0' },
  { id: 'hyg-h264-mask0', game: 'hyg', filename: 'screen_indoor_enc.usm', entryVersion: '1.0.0' },
  { id: 'hyg-vp9-mask0', game: 'hyg', filename: 'Cs_96_Systems_HairDyeingCS_Part02_enc.usm', entryVersion: '1.0.0' },
  { id: 'hyg-mpeg1-mask0', game: 'hyg', filename: 'ShakeTree_enc.usm', entryVersion: '1.0.0' },
]

async function detectFormat(apiUrl, rec) {
  // 服务端首次 usm-detect 可能需要冷启动构建索引/缓存，超时放宽并在超时后重试一次
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 45000)
    try {
      const res = await fetch(`${apiUrl}/api/usm-detect?${mediaQuery(rec)}`, { signal: controller.signal })
      if (!res.ok) {
        if (attempt === 0)
          continue
        return null
      }
      const data = await res.json()
      if (data.format)
        return data.format
      return null
    }
    catch {}
    finally {
      clearTimeout(timer)
    }
  }
  return null
}

async function mapPool(items, concurrency, worker) {
  const results = Array.from({ length: items.length })
  let next = 0
  async function run() {
    while (next < items.length) {
      const idx = next++
      results[idx] = await worker(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()))
  return results
}

function pickSpread(list, maxCount) {
  if (list.length <= maxCount)
    return list
  const out = []
  const seen = new Set()
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (list.length - 1)) / (maxCount - 1))
    if (!seen.has(idx)) {
      seen.add(idx)
      out.push(list[idx])
    }
  }
  return out
}

/**
 * 生成测试用例矩阵：锚点优先 + 动态补齐未覆盖组合 + wasm 强制回退。
 */
async function buildCases(opts, byGame) {
  const cases = []
  const missingAnchors = []
  const coveredCombos = new Set()

  for (const spec of ANCHOR_SPECS) {
    const rows = byGame[spec.game] ?? []
    const rec = rows.find(r => r.filename === spec.filename && r.entryVersion === spec.entryVersion)
    if (!rec) {
      missingAnchors.push(`${spec.id} (${spec.filename}@${spec.entryVersion})`)
      continue
    }
    const detected = await detectFormat(opts.api, rec)
    if (!detected) {
      missingAnchors.push(`${spec.id} (usm-detect 未确认格式)`)
      continue
    }
    cases.push({ id: spec.id, rec, expect: detected, minChannels: spec.minChannels ?? 0, source: 'anchor' })
    coveredCombos.add(`${spec.game}|${detected}|${rec.keyMode}`)
  }

  // 动态组合补齐：对未覆盖的 游戏×格式×keyMode 各选一个代表
  for (const [game, rows] of Object.entries(byGame)) {
    if (!rows.length)
      continue
    const rawGroups = new Map()
    for (const r of rows) {
      const k = `${r.raw}|${r.keyMode}`
      if (!rawGroups.has(k))
        rawGroups.set(k, [])
      rawGroups.get(k).push(r)
    }

    const buckets = new Map()
    for (const [rawKey, list] of rawGroups) {
      const sorted = [...list].sort((a, b) => a.localSize - b.localSize)
      const rawFmt = rawKey.split('|')[0]
      // 粗判格式与真实格式可能不一致（例如部分 Annex-B 样本实际是 H.264），加大抽样量降低漏组合概率
      const sampleCount = rawFmt === 'mpeg1' ? 24 : 12
      let candidates = pickSpread(sorted, sampleCount)
      let confirmed = await mapPool(candidates, 4, async rec => ({ rec, format: await detectFormat(opts.api, rec) }))
      // 若粗判命中真实格式的比例很低（混有大量异格式文件），补充更多候选再探一次
      const hitRatio = confirmed.filter(x => x.format === rawFmt).length / Math.max(1, candidates.length)
      if (hitRatio < 0.4 && sorted.length > candidates.length) {
        const extra = pickSpread(sorted.filter(r => !candidates.includes(r)), 32)
        const extraConfirmed = await mapPool(extra, 4, async rec => ({ rec, format: await detectFormat(opts.api, rec) }))
        confirmed = [...confirmed, ...extraConfirmed]
        candidates = [...candidates, ...extra]
      }

      for (const { rec, format } of confirmed) {
        if (!format)
          continue
        const key = `${format}|${rec.keyMode}`
        if (!buckets.has(key))
          buckets.set(key, [])
        buckets.get(key).push(rec)
      }
    }

    const sortedBucketKeys = [...buckets.keys()].sort()
    for (const key of sortedBucketKeys) {
      const bucket = buckets.get(key)
      const comboId = `${game}|${key}`
      if (coveredCombos.has(comboId))
        continue
      // 优先选 1~80MB 且有直链的适中文件，其次最小文件，控制下载与转码耗时
      const ranked = [...bucket].sort((a, b) => score(b) - score(a) || a.localSize - b.localSize)
      const rep = ranked[0]
      const [format] = key.split('|')
      cases.push({ id: `combo-${game}-${format}-${rep.keyMode}`, rec: rep, expect: format, minChannels: 0, source: 'dynamic' })
      coveredCombos.add(comboId)
      console.log(`[matrix] 动态补充组合用例: ${cases.at(-1).id} (${rep.filename}@${rep.entryVersion})`)
    }
  }

  // wasm 流式回退：对 hk4e、nap 各强制 /api/usm-webm 500，验证回退到 usm-proxy + wasm MSE
  for (const game of ['hk4e', 'nap']) {
    const existing = cases.find(c => c.rec.game === game && c.expect === 'vp9' && c.rec.keyMode === 'mask-str')
      ?? cases.find(c => c.rec.game === game && c.expect === 'vp9')
    if (!existing)
      continue
    cases.push({
      id: `fallback-wasm-${game}`,
      rec: existing.rec,
      expect: 'vp9',
      minChannels: 0,
      forceWasm: true,
      source: 'fallback',
    })
  }

  return { cases, missingAnchors, coveredCombos: [...coveredCombos].sort() }
}

function score(r) {
  const mb = r.localSize / 1048576
  return (r.directUrl ? 2 : 0) + (mb >= 1 && mb <= 80 ? 1 : 0)
}

/** 统计本地 USM 中非空 @SFA 音轨的通道集合（用于无音轨收敛断言） */
function countLocalSfaChannels(absPath) {
  try {
    const stat = fs.statSync(absPath)
    if (stat.size > 1024 * 1024 * 1024)
      return null
    const buf = new Uint8Array(fs.readFileSync(absPath))
    const chs = new Set()
    for (const c of parseUsmChunks(buf)) {
      if (c.type === '@SFA' && c.data.length >= 4)
        chs.add(c.chno)
    }
    return chs.size
  }
  catch {
    return null
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const gameRoots = resolveGameRoots(opts.gameDirs)
  if (Object.keys(gameRoots).length === 0) {
    console.error('未发现任何本机游戏目录（需含对应 *_Data 目录）。请通过环境变量 HK4E_GAME_DIR / HSR_GAME_DIR / NAP_GAME_DIR / HYG_GAME_DIR 或 --game-dir <game>=<dir> 指定。')
    process.exitCode = 2
    return
  }
  console.log('[setup] 已识别的游戏根目录:', gameRoots)

  fs.mkdirSync(path.dirname(opts.report), { recursive: true })
  const runLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hoyo-files-usm-e2e-logs-'))
  const services = await ensureServices({
    apiUrl: opts.api,
    webUrl: opts.web,
    allowStart: opts.allowStart,
    logDir: runLogDir,
  })

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usm-e2e-profile-'))
  const cdpPort = await getFreePort()
  let browser = null
  const results = []

  try {
    console.log(`[setup] 盘点本机 USM 样本...`)
    const { byGame, missingGames } = inventoryLocalUsm(gameRoots)
    for (const g of missingGames)
      console.log(`[inventory] ${g}: 本机目录不可用或缺元数据，跳过该游戏`)
    for (const [g, rows] of Object.entries(byGame))
      console.log(`[inventory] ${g}: ${rows.length} 个可在线获取的本地 USM`)

    console.log('[matrix] 构建播放矩阵（usm-detect 确认真实格式）...')
    const { cases: allCases, missingAnchors, coveredCombos } = await buildCases(opts, byGame)
    if (missingAnchors.length)
      console.log(`[matrix] 以下锚点本机不存在或不可用（由动态组合兜底，不计失败）: ${missingAnchors.join('; ')}`)
    console.log(`[matrix] 实际格式×密钥组合 ${coveredCombos.length} 个: ${coveredCombos.join(', ')}`)

    const cases = opts.filters.length
      ? allCases.filter(c => opts.filters.some(f => c.id.includes(f)))
      : allCases
    if (!cases.length) {
      throw new Error(opts.filters.length
        ? `过滤条件 ${opts.filters.join(',')} 未匹配到任何用例`
        : '盘点后未生成任何可播放用例（检查本地 USM 是否有对应 history 记录与密钥）')
    }

    const executable = findBrowserExecutable(opts.chrome)
    console.log(`[setup] 启动浏览器: ${executable}`)
    browser = await launchBrowser({ executable, port: cdpPort, profileDir, headless: opts.headless })
    await browser.send('Network.setCacheDisabled', { cacheDisabled: true })

    const netEvents = []
    const exceptions = []
    browser.on((method, params) => {
      if (method === 'Network.responseReceived') {
        const u = params.response.url
        if (u.includes('/api/usm-')) {
          try {
            netEvents.push({ path: new URL(u).pathname, status: params.response.status })
          }
          catch {}
        }
      }
      else if (method === 'Runtime.exceptionThrown') {
        exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
      }
      else if (method === 'Fetch.requestPaused') {
        const url = params.request?.url ?? ''
        let pathname = ''
        try {
          pathname = new URL(url).pathname
        }
        catch {}
        if (pathname === '/api/usm-webm') {
          // 在网络层强制让 usm-webm 失败，验证前端回退到 wasm 流式（usm-proxy）
          netEvents.push({ path: pathname, status: 500 })
          browser.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 500,
            responseHeaders: [
              { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: Buffer.from('forced fallback by test').toString('base64'),
          }).catch(() => {})
        }
        else {
          browser.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
        }
      }
    })

    const ev = browser.evaluate
    const send = browser.send
    async function pressEscape() {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    }
    async function waitFor(fn, timeout = 8000, interval = 150) {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        const r = await fn()
        if (r)
          return r
        await sleep(interval)
      }
      return null
    }

    // 先打开同源首页写入全部 game_dir，之后各游戏播放请求都会显式携带 game_dir（覆盖该参数链路）
    await send('Page.navigate', { url: `${opts.web}/` })
    await sleep(1200)
    await ev(`(() => {
      const dirs = ${JSON.stringify(Object.fromEntries(Object.entries(gameRoots)))};
      for (const [g, dir] of Object.entries(dirs)) localStorage.setItem('game_dir_' + g, dir);
      return true;
    })()`)

    let currentGame = null
    for (const c of cases) {
      const rec = c.rec
      const sfaChannels = countLocalSfaChannels(rec.abs)
      const r = {
        id: c.id,
        game: rec.game,
        file: rec.filename,
        version: rec.entryVersion,
        format: c.expect,
        keyMode: rec.keyMode,
        source: c.source,
        sizeMB: +(rec.localSize / 1048576).toFixed(2),
        sfaChannels,
        ok: false,
        detail: '',
      }
      const exceptionStart = exceptions.length
      try {
        if (currentGame !== rec.game) {
          await send('Page.navigate', { url: `${opts.web}/${rec.game}/usm-history` })
          await waitFor(() => ev(`document.querySelectorAll('.overflow-y-auto [role="button"][tabindex="0"]').length > 0`), 20000)
          await sleep(500)
          // 切换游戏后重新确保 localStorage 中的 game_dir 已写入（SPA 同域保留）
          await ev(`(() => { localStorage.setItem(${JSON.stringify(`game_dir_${rec.game}`)}, ${JSON.stringify(gameRoots[rec.game])}); return true })()`)
          currentGame = rec.game
        }

        // 确保上一用例（含异常中断）遗留的网络拦截已关闭
        await send('Fetch.disable').catch(() => {})

        await ev(`(() => {
          const input = document.querySelector('input[data-search-input]');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, ${JSON.stringify(rec.path)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`)
        await sleep(450)
        // selectFile 是 toggle：已选中的行不要重复点击，否则会把详情面板关掉
        const rowFound = await waitFor(() => ev(`(() => {
          const rows = [...document.querySelectorAll('.overflow-y-auto [role="button"][tabindex="0"]')];
          const row = rows.find(r => r.textContent.includes(${JSON.stringify(rec.filename)}));
          if (!row) return false;
          if (!row.className.includes('bg-blue-100')) row.click();
          return true;
        })()`), 8000)
        if (!rowFound) {
          r.detail = '列表中未找到目标行'
          results.push(r)
          console.log(`FAIL  ${r.id}: ${r.detail}`)
          continue
        }
        await sleep(350)

        // 点击「在线播放」前清空本用例网络记录并按需开启 usm-webm 网络层拦截，确保 usm-detect 与后续请求都被完整记录
        netEvents.length = 0
        if (c.forceWasm)
          await send('Fetch.enable', { patterns: [{ urlPattern: '*usm-webm*' }] })

        const clickPlayBtn = () => ev(`(() => {
          const cards = [...document.querySelectorAll('div')].filter(d => d.querySelector(':scope > div > span.font-semibold')?.textContent.trim() === ${JSON.stringify(`v${rec.entryVersion}`)});
          const card = cards.find(d => d.className.includes('rounded-lg') && d.className.includes('border'));
          if (!card) return 'no-card';
          const btn = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === '在线播放');
          if (!btn) return 'no-play-btn';
          btn.click();
          return 'ok';
        })()`)
        let versionClicked = await clickPlayBtn()
        if (versionClicked === 'no-card') {
          // 兜底：若详情未打开则重新点选该行一次
          await ev(`(() => {
            const rows = [...document.querySelectorAll('.overflow-y-auto [role="button"][tabindex="0"]')];
            const row = rows.find(r => r.textContent.includes(${JSON.stringify(rec.filename)}));
            if (row && !row.className.includes('bg-blue-100')) row.click();
            return true;
          })()`)
          await sleep(400)
          versionClicked = await clickPlayBtn()
        }
        if (versionClicked !== 'ok') {
          r.detail = `版本卡片点击失败: ${versionClicked}`
          results.push(r)
          console.log(`FAIL  ${r.id}: ${r.detail}`)
          continue
        }

        const dialogExists = await waitFor(() => ev(`!!document.querySelector('[role="dialog"][aria-label="USM 视频播放器"]')`), 10000)
        if (!dialogExists) {
          r.detail = '播放器弹窗未打开'
          results.push(r)
          console.log(`FAIL  ${r.id}: ${r.detail}`)
          continue
        }

        const play = await ev(`(async () => {
          const deadline = Date.now() + ${c.forceWasm ? Math.max(60000, opts.timeoutMs) : opts.timeoutMs};
          let last = {};
          while (Date.now() < deadline) {
            const d = document.querySelector('[role="dialog"][aria-label="USM 视频播放器"]');
            if (!d) return { state: 'no-dialog' };
            const txt = d.innerText;
            if ([...d.querySelectorAll('button')].some(b => b.textContent.trim() === '重试')) {
              return { state: 'error', text: txt.slice(0, 500) };
            }
            const video = d.querySelector('video');
            const channelBtns = [...d.querySelectorAll('button')]
              .map(b => b.textContent.trim())
              .filter(t => /^(汉语|英语|日语|韩语|通道 \\d+)$/.test(t));
            const audioLoading = /加载音频中|四音轨加载中/.test(txt);
            if (video && video.readyState >= 2 && video.videoWidth > 0 && Number.isFinite(video.duration) && video.duration > 0 && (video.currentTime > 0.05 || video.ended)) {
              const audioLines = txt.split('\\n').map(s => s.trim()).filter(s => /音频|音轨|四音轨|加载完成/.test(s));
              return { state: 'playing', vw: video.videoWidth, vh: video.videoHeight, duration: video.duration, currentTime: video.currentTime, ended: video.ended, channelBtns, audioLines };
            }
            last = { text: txt.slice(0, 300), readyState: video?.readyState, vw: video?.videoWidth, dur: video?.duration, cur: video?.currentTime, audioLoading };
            await new Promise(r => setTimeout(r, 250));
          }
          return { state: 'timeout', last };
        })()`)

        // 视频出帧后给音频加载收尾时间（最多 8s），不允许停留在“加载音频中.../四音轨加载中...”
        let audioSettle = null
        if (play.state === 'playing') {
          audioSettle = await ev(`(async () => {
            const deadline = Date.now() + 8000;
            const read = () => {
              const d = document.querySelector('[role="dialog"][aria-label="USM 视频播放器"]');
              if (!d) return { gone: true };
              const txt = d.innerText;
              return {
                loading: /加载音频中|四音轨加载中/.test(txt),
                chans: [...d.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => /^(汉语|英语|日语|韩语|通道 \\d+)$/.test(t)),
                audioText: (txt.match(/音频通道[^\\n]*|未找到可用音轨|音频加载失败|加载音频中[^\\n]*|四音轨加载中[^\\n]*|已加载[^\\n]*音轨/g) || []).join(' | '),
              };
            };
            while (Date.now() < deadline) {
              const s = read();
              if (s.gone || !s.loading)
                return s;
              await new Promise(r => setTimeout(r, 250));
            }
            return { ...read(), timedOut: true };
          })()`)
        }
        await sleep(400)

        const post = await ev(`(() => {
          const d = document.querySelector('[role="dialog"][aria-label="USM 视频播放器"]');
          if (!d) return { present: false };
          const video = d.querySelector('video');
          return {
            present: true,
            error: [...d.querySelectorAll('button')].some(b => b.textContent.trim() === '重试'),
            vw: video?.videoWidth ?? 0,
            vh: video?.videoHeight ?? 0,
            duration: video?.duration ?? 0,
            currentTime: video?.currentTime ?? 0,
            ended: video?.ended ?? false,
            text: d.innerText,
          };
        })()`)

        const expectedEndpoint = c.expect === 'vp9' ? '/api/usm-webm' : '/api/usm-mp4'
        const hasDetect = netEvents.some(e => e.path === '/api/usm-detect' && e.status === 200)
        const hasMain = c.forceWasm
          ? netEvents.some(e => e.path === '/api/usm-proxy' && e.status === 200) && netEvents.some(e => e.path === '/api/usm-webm' && e.status === 500)
          : netEvents.some(e => e.path === expectedEndpoint && e.status === 200)
        const needProxy = c.forceWasm || c.expect === 'vp9' || rec.game === 'hkrpg'
        const hasProxy = netEvents.some(e => e.path === '/api/usm-proxy' && e.status === 200)
        const videoOk = play.state === 'playing' && post.present && !post.error && post.vw > 0 && (post.currentTime > 0.01 || post.ended || play.currentTime > 0.01)

        const loadingStuck = audioSettle?.loading === true
        const channels = audioSettle?.chans ?? []
        const audioText = audioSettle?.audioText ?? ''
        // 无音轨收敛检查：对齐 playServerVp9 / hkrpg playH264 分支——只要没加载出任何通道按钮，
        // 最终状态就应当是「未找到可用音轨」，绝不能停在加载中或异常文案
        const standardAudioPath = !c.forceWasm && (c.expect === 'vp9' || (rec.game === 'hkrpg' && (c.expect === 'h264' || c.expect === 'mpeg1')))
        const noSfaConverged = !(channels.length === 0 && standardAudioPath && videoOk) || audioText.includes('未找到可用音轨')
        const enoughChannels = channels.length >= (c.minChannels ?? 0)
        const caseExceptions = exceptions.slice(exceptionStart)

        // 关闭网络拦截后再按 Esc 关闭最上层：播放器应关闭，详情面板不应被连带关闭
        await send('Fetch.disable').catch(() => {})
        await pressEscape()
        const playerClosed = await waitFor(() => ev(`!document.querySelector('[role="dialog"][aria-label="USM 视频播放器"]')`), 5000)
        const detailKept = await ev(`(() => [...document.querySelectorAll('button')].some(b => b.textContent.trim() === '在线播放'))()`)

        const problems = []
        if (!videoOk)
          problems.push(`videoOk=false(state=${play.state}${play.last ? ` ${JSON.stringify(play.last).slice(0, 160)}` : ''})`)
        if (!hasDetect)
          problems.push('usm-detect 未返回 200')
        if (!hasMain)
          problems.push(c.forceWasm ? '回退路径未走 usm-proxy / 未尝试 usm-webm' : `主端点 ${expectedEndpoint} 未返回 200`)
        if (needProxy && !hasProxy)
          problems.push('音频 usm-proxy 未返回 200')
        if (loadingStuck)
          problems.push('音频状态卡在「加载音频中.../四音轨加载中...」')
        if (!noSfaConverged)
          problems.push(`无 @SFA 音轨但未显示「未找到可用音轨」(audioText=${audioText || '空'})`)
        if (!enoughChannels)
          problems.push(`音轨通道数 ${channels.length} < 预期 ${c.minChannels}`)
        if (!playerClosed)
          problems.push('Esc 未关闭播放器')
        if (!detailKept)
          problems.push('Esc 误关了下层详情面板')
        if (caseExceptions.length)
          problems.push(`运行期异常 ${caseExceptions.length}: ${caseExceptions[0]?.slice(0, 120)}`)

        r.play = { state: play.state, vw: post.vw, duration: post.duration, currentTime: post.currentTime, net: netEvents.map(e => `${e.path}:${e.status}`) }
        r.audio = { channels, loadingStuck, audioText }
        r.ok = problems.length === 0
        r.detail = r.ok
          ? `${post.vw}×${post.vh || ''} ${Number(post.duration).toFixed(1)}s channels=[${channels.join(',')}]${audioText ? ` audio="${audioText}"` : ''}`
          : problems.join('；')

        if (!playerClosed)
          await ev(`(() => { document.querySelector('[role="dialog"][aria-label="USM 视频播放器"] button[aria-label]')?.click(); return true })()`)
      }
      catch (err) {
        r.detail = `exception: ${err.message}`
        try {
          await send('Fetch.disable').catch(() => {})
          await pressEscape()
          await sleep(200)
        }
        catch {}
      }
      results.push(r)
      console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id} [${r.game} ${r.format} ${r.keyMode}] ${r.detail}`)
    }
  }
  finally {
    if (browser) {
      try {
        await browser.close()
      }
      catch (err) {
        console.warn(`[e2e] 关闭浏览器异常: ${err.message}`)
      }
    }
    await services.stop()
  }

  const passed = results.filter(x => x.ok).length
  console.log(`\nSUMMARY ${passed}/${results.length} passed`)
  fs.writeFileSync(opts.report, JSON.stringify({ passed, total: results.length, results }, null, 2))
  console.log(`报告已写入: ${opts.report}`)
  process.exitCode = results.length > 0 && passed === results.length ? 0 : 1
}

main().catch((err) => {
  console.error(`\nE2E 执行失败: ${err.message}`)
  process.exitCode = 2
})
