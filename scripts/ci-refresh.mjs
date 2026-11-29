#!/usr/bin/env node
/**
 * CI 数据刷新入口 (site 分支专用): 不启动数据服务器, 直接驱动 server/refresh.mjs。
 *
 * 用法:
 *   node scripts/ci-refresh.mjs                       # 全部游戏
 *   node scripts/ci-refresh.mjs --game hk4e           # 单个游戏
 *   node scripts/ci-refresh.mjs --game hk4e,hkrpg     # 多个游戏
 *   node scripts/ci-refresh.mjs --data <pkg_version 目录>
 *
 * 刷新范围: 版本条目 / 文件清单 / chunk 快照 / 直链安装包 / 预下载差异 / USM 历史。
 * 不包含 USM 密钥补齐 (维持手工验证流程)。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gameStatus, refreshGame } from '../server/refresh.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function argValue(name, fallback = null) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const dataDir = path.resolve(argValue('--data', path.resolve(__dirname, '../pkg_version')))
const gameArg = argValue('--game', 'all')
const games = gameArg === 'all' ? ['hk4e', 'hkrpg', 'nap', 'bh3'] : gameArg.split(',')

for (const gameId of games) {
  console.log(`\n===== refresh ${gameId} =====`)
  const result = await refreshGame(gameId, dataDir, msg => console.log(msg))
  console.log(`[ci] ${gameId} done: ${JSON.stringify(result ?? {})}`)
}

console.log('\n===== status =====')
console.log(JSON.stringify(gameStatus(dataDir), null, 2))
