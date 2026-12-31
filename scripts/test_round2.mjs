import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { QueryClient } from '@tanstack/vue-query'
import { computed, ref } from 'vue'
import { downloadPredownloadFiles, findUsmKey, predownloadDir, predownloadSummary, refreshGame, updateUsmHistory } from '../server/refresh.mjs'
import { runTranscoder } from '../server/transcoder.mjs'
import { invalidateGameData, useGameDataRevision } from '../src/api/gameData.ts'
import { selectUsmKey } from '../src/utils/usmKey.ts'
import { virtualRange } from '../src/utils/virtualRange.ts'
import { loadScopedManifests } from '../src/utils/scopedManifests.ts'

const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const digest = data => createHash('md5').update(data).digest('hex')
const originalFetch = globalThis.fetch

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hoyo-round2-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}
async function write(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}
const json = (file, obj) => write(file, JSON.stringify(obj))
const record = (name, bytes) => JSON.stringify({ remoteName: name, md5: digest(bytes), fileSize: bytes.length })
function mockFetch(t, handler) {
  globalThis.fetch = (url, init) => String(url).startsWith('data:') ? originalFetch(url, init) : handler(String(url), init)
  t.after(() => { globalThis.fetch = originalFetch })
}
function zstd(bytes) {
  return Buffer.concat([Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x20, bytes.length, (bytes.length << 3) | 1, 0, 0]), bytes])
}

async function installBuild(data, version, build, contents) {
  const bytes = Buffer.from(contents)
  const compressed = zstd(bytes)
  const snapshot = { data: { tag: version, build_id: build, manifests: [] } }
  const fingerprint = createHash('sha256').update(JSON.stringify(snapshot.data)).digest('hex')
  await json(path.join(data, 'chunk', `nap_${version}.json`), snapshot)
  await json(path.join(data, 'chunk', `nap_${version}.index.json`), {
    schema: 2, fingerprint, files: { 'same.bin': { size: bytes.length, md5: digest(bytes), url_prefix: `https://autopatchcn.juequling.com/${build}`, chunks: [{ id: 'part', offset: 0, compressed_size: compressed.length, uncompressed_size: bytes.length, compressed_md5: digest(compressed), uncompressed_md5: digest(bytes) }] } },
  })
  await json(path.join(data, 'predownload/nap.json'), { game: 'nap', predownload_version: version, build_id: build, tags: ['1.0.0'], diffs: { '1.0.0': { entries: { added: [{ file: 'same.bin', size: bytes.length, md5: digest(bytes) }] }, stats: {} } } })
  return compressed
}

test('concurrent different versions and builds cannot overwrite each other; invalid selections are reported', async (t) => {
  const dir = await fixture(t), data = path.join(dir, 'data')
  let oldStarted, releaseOld
  const started = new Promise(resolve => { oldStarted = resolve })
  const released = new Promise(resolve => { releaseOld = resolve })
  const old = await installBuild(data, '2.0.0', 'buildA', 'old!')
  let newer
  mockFetch(t, async url => {
    if (url.includes('/buildA/')) { oldStarted(); await released; return new Response(old) }
    return new Response(newer)
  })
  const pending = downloadPredownloadFiles('nap', data, { tag: '1.0.0', buildId: 'buildA', files: ['same.bin'] })
  await started
  try {
    newer = await installBuild(data, '2.0.0', 'buildB', 'new!')
    const second = await downloadPredownloadFiles('nap', data, { tag: '1.0.0', buildId: 'buildB', files: ['same.bin'] })
    releaseOld()
    const first = await pending
    assert.equal(first.ok.length, 1)
    assert.equal(second.ok.length, 1)
    assert.notEqual(first.output_dir, second.output_dir)
    assert.equal(await fs.readFile(path.join(first.output_dir, 'same.bin'), 'utf8'), 'old!')
    assert.equal(await fs.readFile(path.join(second.output_dir, 'same.bin'), 'utf8'), 'new!')
    newer = await installBuild(data, '3.0.0', 'buildB', 'next')
    const third = await downloadPredownloadFiles('nap', data, { tag: '1.0.0', buildId: 'buildB', files: ['same.bin', 'absent.bin'] })
    assert.notEqual(second.output_dir, third.output_dir)
    assert.equal(third.ok.length, 1)
    assert.equal(third.failed[0].file, 'absent.bin')
    assert.equal(await fs.readFile(path.join(third.output_dir, 'same.bin'), 'utf8'), 'next')
  }
  finally { releaseOld(); await pending }
})

test('successful refresh with no patch manifests removes obsolete predownload and synthesized history', async (t) => {
  const data = await fixture(t)
  const main = { tag: '2.0.0', branch: 'main', package_id: 'fixture', password: 'fixture' }
  const snapshot = { retcode: 0, data: { tag: main.tag, build_id: 'main', manifests: [] } }
  await json(path.join(data, 'chunk/nap_2.0.0.json'), snapshot)
  await write(path.join(data, 'nap/2.0.0/pkg_version'), record('stable.usm', 'stable'))
  await json(path.join(data, 'predownload/nap.json'), { game: 'nap', predownload_version: '2.1.0', current_version: main.tag, build_id: 'obsolete', tags: [main.tag], diffs: { [main.tag]: { entries: { added: [{ file: 'phantom.usm', md5: digest('x'), size: 1 }], modified: [], deleted: [] }, stats: {} } } })
  await updateUsmHistory('nap', data)
  const historyFile = path.join(data, 'usm/nap_history.json')
  assert.ok(JSON.parse(await fs.readFile(historyFile, 'utf8'))['phantom.usm'])
  mockFetch(t, async url => {
    if (url.includes('getGameBranches')) return Response.json({ retcode: 0, data: { game_branches: [{ main, pre_download: null }] } })
    if (url.includes('getGamePackages')) return Response.json({ retcode: 0, data: { game_packages: [] } })
    if (url.includes('getPatchBuild')) return Response.json({ retcode: 0, data: { tag: main.tag, manifests: [] } })
    if (url.includes('getBuild')) return Response.json(snapshot)
    throw Error('unexpected URL')
  })
  const result = await refreshGame('nap', data)
  assert.equal(result.predownload, null)
  assert.equal(await predownloadSummary('nap', data), null)
  assert.equal(JSON.parse(await fs.readFile(historyFile, 'utf8'))['phantom.usm'], undefined)
})

test('USM history catches intermediate additions, removals and reappearances without duplicate records', async (t) => {
  const data = await fixture(t)
  const list = version => path.join(data, 'nap', version, 'pkg_version')
  await write(list('1.0.0'), record('lost.usm', 'old'))
  await updateUsmHistory('nap', data)
  await write(list('2.0.0'), `${record('stable.usm', 'new')}\n${record('temporary.usm', 'x')}`)
  await write(list('3.0.0'), record('stable.usm', 'new'))
  await write(list('4.0.0'), `${record('stable.usm', 'new')}\n${record('lost.usm', 'new')}`)
  await updateUsmHistory('nap', data)
  const file = path.join(data, 'usm/nap_history.json')
  const before = await fs.readFile(file, 'utf8')
  const history = JSON.parse(before)
  assert.deepEqual(history['lost.usm'].versions.map(v => [v.version, v.state]), [['1.0.0', 'AVAILABLE'], ['2.0.0', 'DELETED'], ['4.0.0', 'AVAILABLE']])
  assert.deepEqual(history['temporary.usm'].versions.map(v => [v.version, v.state]), [['2.0.0', 'AVAILABLE'], ['3.0.0', 'DELETED']])
  await updateUsmHistory('nap', data)
  assert.equal(await fs.readFile(file, 'utf8'), before)
})

test('tracked current USM history matches the repaired game manifests', async () => {
  for (const [game, version] of [['hkrpg', '4.8.0'], ['nap', '3.4.0']]) {
    const data = path.join(root, 'pkg_version')
    const history = JSON.parse(await fs.readFile(path.join(data, 'usm', `${game}_history.json`), 'utf8'))
    const lines = (await fs.readFile(path.join(data, game, version, 'pkg_version'), 'utf8')).split('\n')
    const current = new Map(lines.filter(line => line.trim()).map(line => JSON.parse(line))
      .filter(row => row.remoteName?.toLowerCase().endsWith('.usm')).map(row => [row.remoteName, row]))
    for (const [file, row] of current) {
      const entry = history[file]
      assert.equal(entry?.state, 'AVAILABLE', file)
      assert.equal(entry.versions.at(-1)?.md5, row.md5, file)
      assert.equal(entry.versions.at(-1)?.size, row.fileSize, file)
    }
    for (const [file, entry] of Object.entries(history)) {
      if (entry.state === 'AVAILABLE') assert.ok(current.has(file), file)
    }
  }
})

test('shared key lookup chooses path and version instead of the default filename key', async (t) => {
  const library = {
    keys: { same: '1111111111111111', historical: '4444444444444444' },
    pathKeys: { 'sub/same': '2222222222222222', 'other/same': '3333333333333333' },
    versionKeys: { historical: { '2.0.0': '5555555555555555', '3.0.0': '4444444444444444' } },
  }
  assert.equal(selectUsmKey(library, 'Root/sub/same.usm', '2.0.0'), '2222222222222222')
  assert.equal(selectUsmKey(library, 'Root/other/same.usm'), '3333333333333333')
  assert.equal(selectUsmKey(library, 'historical.usm', '2.9.0'), '5555555555555555')
  assert.equal(selectUsmKey(library, 'historical.usm', '1.0.0'), null)
  const data = await fixture(t)
  await json(path.join(data, 'usm/nap_keys.json'), library.keys)
  await json(path.join(data, 'usm/nap_keys_by_path.json'), { keys: library.pathKeys })
  await json(path.join(data, 'usm/nap_keys_versions.json'), library.versionKeys)
  assert.equal(await findUsmKey(data, 'nap', 'Root/sub/same.usm', '2.0.0'), '2222222222222222')
  assert.equal(await findUsmKey(data, 'nap', 'historical.usm', '2.9.0'), '5555555555555555')
})

test('predownload search filters before paging and reports exact totals', async (t) => {
  const data = await fixture(t)
  const entries = { added: Array.from({ length: 301 }, (_, i) => ({ file: `same_added_${i}.bin`, size: 1 })), modified: [{ file: 'same_modified.bin', size: 2 }], deleted: [{ file: 'same_deleted.bin', size: 3 }] }
  await json(path.join(data, 'predownload/nap.json'), { game: 'nap', tags: ['1.0.0'], diffs: { '1.0.0': { entries } } })
  const filtered = await predownloadDir('nap', data, '1.0.0', '', 'same', { kind: 'modified' })
  assert.equal(filtered.total, 1)
  assert.equal(filtered.files[0].file, 'same_modified.bin')
  assert.equal(filtered.truncated, false)
  const page = await predownloadDir('nap', data, '1.0.0', '', 'same', { offset: 300 })
  assert.equal(page.total, 303)
  assert.equal(page.files.length, 3)
  assert.equal(page.truncated, false)
})

test('refresh invalidates only the affected game queries and signals page-local caches', async () => {
  const client = new QueryClient()
  const game = ref('nap')
  const revision = useGameDataRevision(computed(() => game.value))
  const before = revision.value
  const keys = [['game-versions', 'nap'], ['usm-history', 'nap'], ['chunk-info', 'nap', '1.0.0'], ['predownload-dir', 'nap', '1.0.0'], ['game-versions', 'hk4e']]
  for (const key of keys) client.setQueryData(key, { old: true })
  await invalidateGameData(client, 'nap')
  for (const key of keys.slice(0, -1)) assert.equal(client.getQueryState(key).isInvalidated, true)
  assert.equal(client.getQueryState(keys.at(-1)).isInvalidated, false)
  assert.equal(revision.value, before + 1)
  client.clear()
})

test('late Chunk result from a switched game or invalidated request cannot enter the new cache', async () => {
  const cache = new Map()
  let game = 'nap', resolveOld
  const oldSignal = new AbortController()
  const pending = loadScopedManifests(cache, game, '1.0.0', oldSignal.signal, () => game, () => new Promise(resolve => { resolveOld = resolve }))
  game = 'hk4e'
  oldSignal.abort()
  cache.clear()
  const fresh = await loadScopedManifests(cache, game, '1.0.0', new AbortController().signal, () => game, async () => ({ manifests: ['fresh'] }))
  resolveOld({ manifests: ['stale'] })
  assert.deepEqual(fresh, ['fresh'])
  assert.equal(await pending, null)
  assert.equal(cache.has('nap:1.0.0'), false)
  assert.deepEqual(cache.get('hk4e:1.0.0'), ['fresh'])
})

test('transcoder cancellation terminates the subprocess and bounded input streaming completes', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const task = runTranscoder(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal })
  setTimeout(() => controller.abort(), 150)
  await assert.rejects(task, { name: 'AbortError' })
  assert.ok(Date.now() - started < 3000)
  await runTranscoder(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], { input: Array.from({ length: 80 }, () => Buffer.alloc(65536)), timeout: 5000 })
})

test('virtualization restricts mounted rows and keeps final row reachable', () => {
  const count = 13558
  const first = virtualRange(count, 0, 400, 40)
  const middle = virtualRange(count, 260000, 400, 40)
  const last = virtualRange(count, count * 40, 400, 40)
  assert.ok(first.end - first.start <= 26)
  assert.ok(middle.end - middle.start <= 26)
  assert.equal(last.end, count)
  assert.equal(last.before + (last.end - last.start) * 40 + last.after, count * 40)
})

test('local proxy rejects wrong same-name directories and mismatched historical bytes', async (t) => {
  const data = await fixture(t)
  const gameDir = path.join(data, 'game')
  const persistent = 'ZenlessZoneZero_Data/Persistent/Video/HD'
  const streaming = 'ZenlessZoneZero_Data/StreamingAssets/Video/HD'
  await write(path.join(gameDir, streaming, 'Other/same.usm'), 'wrong')
  await write(path.join(gameDir, persistent, 'Expected/valid.usm'), 'recent')
  await write(path.join(gameDir, streaming, 'Expected/valid.usm'), 'old')
  const child = spawn(process.execPath, [path.join(root, 'server/server.mjs'), '--port', '0', '--data', data], { windowsHide: true })
  t.after(async () => { if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)) } })
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('startup timeout')), 10000)
    child.on('error', reject)
    child.stdout.on('data', b => { const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(b)); if (match) { clearTimeout(timer); resolve(Number(match[1])) } })
    child.stderr.on('data', bytes => process.stderr.write(bytes))
  })
  function request(file, fields = {}) {
    const params = new URLSearchParams({ game: 'nap', game_dir: gameDir, file, ...fields })
    return new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path: `/api/usm-proxy?${params}` }, res => {
        let bytes = ''; res.setEncoding('utf8'); res.on('data', x => bytes += x); res.on('end', () => resolve({ status: res.statusCode, bytes }))
      }).on('error', reject)
    })
  }
  assert.notEqual((await request(`${streaming}/Expected/same.usm`)).status, 200)
  assert.deepEqual(await request(`${streaming}/Expected/valid.usm`, { content_version: '1.0.0', expected_md5: digest('old'), expected_size: '3' }), { status: 200, bytes: 'old' })
  assert.notEqual((await request(`${streaming}/Expected/valid.usm`, { content_version: '1.0.0', expected_md5: digest('bad'), expected_size: '3' })).status, 200)
})
