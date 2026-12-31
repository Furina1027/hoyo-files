import fs from 'node:fs/promises'
import path from 'node:path'

const CDN_SUFFIXES = ['yuanshen.com', 'bhsr.com', 'juequling.com', 'bh3.com', 'hygxbgd.com', 'hoyoverse.com', 'mihoyo.com']
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

export function allowedHost(value, allowedHosts = []) {
  try {
    if (!value || /[\s/@?#\\]/.test(value))
      return false
    const { hostname } = new URL(`http://${value}`)
    return [...LOOPBACK, ...allowedHosts].includes(hostname.toLowerCase())
  }
  catch {
    return false
  }
}

export function originAllowed(origin, allowedHosts = []) {
  if (!origin)
    return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && origin === url.origin && allowedHost(url.host, allowedHosts)
  }
  catch {
    return false
  }
}

export function safeDirectUrl(raw) {
  try {
    const url = new URL(String(raw))
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
      && CDN_SUFFIXES.some(s => url.hostname === s || url.hostname.endsWith(`.${s}`)))
      return url.href
  }
  catch { /* 无效 URL */ }
  return ''
}

/** 每次重定向都验证目标，避免直链白名单被绕过。 */
export async function fetchCdn(raw, init = {}) {
  let url = raw
  for (let redirects = 0; redirects <= 5; redirects++) {
    url = safeDirectUrl(url)
    if (!url)
      throw new Error('不允许的 CDN 地址')
    const response = await fetch(url, { ...init, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status))
      return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location)
      throw new Error('CDN 重定向缺少地址')
    url = new URL(location, url).href
  }
  throw new Error('CDN 重定向次数超限')
}

export function isSafeVersion(version) {
  return /^\d+\.\d+\.\d+$/.test(version)
}

export function isSafeRelPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && value.split(/[\\/]/).every(seg => seg && seg !== '.' && seg !== '..'
      && !/[\x00-\x1F:<>"|?*]/.test(seg) && !/[. ]$/.test(seg)
      && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(seg))
}

export function isWithin(root, target) {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** 校验真实目录与文件，拒绝符号链接或 junction 穿越。 */
export async function existingFileWithin(root, target) {
  if (!isWithin(root, target))
    return null
  try {
    const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(target)])
    if (isWithin(realRoot, realTarget) && (await fs.stat(realTarget)).isFile())
      return realTarget
  }
  catch { /* 文件不存在或不可读 */ }
  return null
}

/** 创建安全的输出目录，逐段验证，防止现有 junction 将下载写到根外。 */
export async function safeOutputDirectory(root, relative = '') {
  if (relative && !isSafeRelPath(relative))
    throw new Error('不安全的下载目录路径')
  const segments = relative ? relative.split(/[\\/]/) : []
  const realRoot = await fs.realpath(root)
  let parent = realRoot
  for (const segment of segments) {
    const next = path.join(parent, segment)
    try { await fs.mkdir(next) }
    catch (err) { if (err.code !== 'EEXIST') throw err }
    const stat = await fs.lstat(next)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('下载目录必须是普通目录，不能是符号链接')
    parent = await fs.realpath(next)
    if (!isWithin(realRoot, parent))
      throw new Error('下载目录超出允许范围')
  }
  return parent
}

export async function safeOutputPath(root, relative) {
  if (!isSafeRelPath(relative))
    throw new Error('不安全的下载文件路径')
  const segments = relative.split(/[\\/]/)
  const parent = await safeOutputDirectory(root, segments.slice(0, -1).join('/'))
  const output = path.join(parent, segments.at(-1))
  try {
    const stat = await fs.lstat(output)
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('下载目标不是普通文件')
  }
  catch (err) { if (err.code !== 'ENOENT') throw err }
  return output
}
