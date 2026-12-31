import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'
import { downloadPredownloadFiles, downloadChunkFile, ensureChunkIndex, readJsonCached, updateUsmHistory } from '../server/refresh.mjs'
import { fetchCdn, safeOutputPath, isSafeRelPath } from '../server/security.mjs'
import { downloadChunks } from '../src/utils/chunk.ts'

const digest = bytes => createHash('md5').update(bytes).digest('hex')
const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const originalFetch = globalThis.fetch

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hoyo-files-review-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function write(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

const json = (file, data) => write(file, JSON.stringify(data))

function stubFetch(t, fn) {
  globalThis.fetch = (url, init) => String(url).startsWith('data:') ? originalFetch(url, init) : fn(String(url), init)
  t.after(() => { globalThis.fetch = originalFetch })
}

// A valid Zstandard frame with a short uncompressed block, no media data required.
function zstd(bytes) {
  assert.ok(bytes.length < 256)
  const block = (bytes.length << 3) | 1
  return Buffer.concat([Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x20, bytes.length, block & 255, block >> 8, 0]), bytes])
}

const good = Buffer.from('good')
const compressed = zstd(good)
const chunk = { id: 'part', offset: 0, compressed_size: compressed.length, uncompressed_size: good.length, compressed_md5: digest(compressed), uncompressed_md5: digest(good) }

test('chunk download validates hashes and layout and atomically replaces the file', async (t) => {
  const dir = await fixture(t)
  const file = path.join(dir, 'out.bin')
  await write(file, 'existing')
  stubFetch(t, async () => new Response(compressed))
  const info = { size: 4, md5: digest(good), url_prefix: 'https://autopatchcn.juequling.com/first', chunks: [chunk] }
  await assert.rejects(downloadChunkFile({ ...info, md5: digest('wrong') }, file), /MD5/)
  assert.equal(await fs.readFile(file, 'utf8'), 'existing')
  await assert.rejects(downloadChunkFile({ ...info, chunks: [{ ...chunk, offset: 1 }] }, file), /布局/)
  assert.equal(await downloadChunkFile(info, file), 4)
  assert.equal(await fs.readFile(file, 'utf8'), 'good')
  assert.deepEqual(await fs.readdir(dir), ['out.bin'])
})

test('frontend chunk downloader checks compressed and uncompressed MD5, offsets, full hash and cancellation', async (t) => {
  stubFetch(t, async () => new Response(compressed))
  const parsed = { id: 'part', offset: 0, compressedSize: compressed.length, uncompressedSize: 4, compressedChecksum: digest(compressed), checksum: digest(good) }
  const signal = new AbortController().signal
  const received = []
  await downloadChunks([parsed], 'https://autopatchcn.juequling.com/a', signal, bytes => { received.push(bytes) }, { size: 4, checksum: digest(good) })
  assert.equal(Buffer.from(received[0]).toString(), 'good')
  await assert.rejects(downloadChunks([{ ...parsed, offset: 2 }], 'https://autopatchcn.juequling.com/a', signal, () => {}), /布局/)
  await assert.rejects(downloadChunks([{ ...parsed, compressedChecksum: digest('wrong') }], 'https://autopatchcn.juequling.com/a', signal, () => {}), /压缩数据/)
  await assert.rejects(downloadChunks([{ ...parsed, checksum: digest('wrong') }], 'https://autopatchcn.juequling.com/a', signal, () => {}), /解压校验/)
  await assert.rejects(downloadChunks([parsed], 'https://autopatchcn.juequling.com/a', signal, () => {}, { checksum: digest('wrong') }), /文件 MD5/)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(downloadChunks([parsed], 'https://autopatchcn.juequling.com/a', aborted.signal, () => {}), { name: 'AbortError' })
})

test('chunk index keeps distinct manifest prefixes, reuses valid cache and invalidates old builds', async (t) => {
  const dir = await fixture(t)
  const schema = protobuf.parse('syntax = "proto3"; message F { string file = 1; int64 size = 4; string md5 = 5; } message M { repeated F files = 1; }').root.lookupType('M')
  const manifest = file => Buffer.from(schema.encode({ files: [{ file, size: 4, md5: digest(good) }] }).finish())
  const first = manifest('first.bin'), second = manifest('other.bin'), next = manifest('new.bin')
  let calls = 0
  stubFetch(t, async url => {
    calls++
    return new Response(url.endsWith('/a') ? first : url.endsWith('/b') ? second : next)
  })
  const ref = (id, bytes) => ({ manifest: { id, compressed_size: bytes.length, uncompressed_size: bytes.length, checksum: digest(bytes) }, manifest_download: { url_prefix: 'https://autopatchcn.juequling.com/manifest' }, chunk_download: { url_prefix: `https://autopatchcn.juequling.com/chunk/${id}`, url_suffix: 'token=1' } })
  const snapshot = path.join(dir, 'chunk', 'nap_2.0.0.json')
  await json(snapshot, { data: { tag: '2.0.0', build_id: 'first', manifests: [ref('a', first), ref('b', second)] } })
  const index = await ensureChunkIndex('nap', dir, '2.0.0')
  assert.notEqual(index['first.bin'].url_prefix, index['other.bin'].url_prefix)
  assert.equal(index['other.bin'].url_suffix, 'token=1')
  await ensureChunkIndex('nap', dir, '2.0.0')
  assert.equal(calls, 2)
  await json(snapshot, { data: { tag: '2.0.0', build_id: 'second', manifests: [ref('c', next)] } })
  const rebuilt = await ensureChunkIndex('nap', dir, '2.0.0')
  assert.equal(rebuilt['first.bin'], undefined)
  assert.ok(rebuilt['new.bin'])
  assert.equal(calls, 3)
  await json(snapshot, { data: { tag: '3.1.0', build_id: 'incorrect', manifests: [] } })
  await assert.rejects(ensureChunkIndex('nap', dir, '2.0.0'), /版本不一致/)
})

test('large JSON is parsed off-thread and cache refreshes after file replacement', async (t) => {
  const dir = await fixture(t)
  const file = path.join(dir, 'large.json')
  const content = 'x'.repeat(9 * 1024 * 1024)
  await json(file, { content })
  const [a, b] = await Promise.all([readJsonCached(file), readJsonCached(file)])
  assert.equal(a, b)
  assert.equal(a.content.length, content.length)
  await json(file, { content: 'changed' })
  assert.equal((await readJsonCached(file)).content, 'changed')
})

test('predownload repairs same-size bad files, rejects invalid tags and keeps task caches separate', async (t) => {
  const dir = await fixture(t)
  const data = path.join(dir, 'data')
  const game = 'nap', version = '2.0.0', tag = '1.0.0', file = 'a.bin'
  const snapshot = { data: { tag: version, build_id: 'x', manifests: [] } }
  const fingerprint = createHash('sha256').update(JSON.stringify(snapshot.data)).digest('hex')
  await json(path.join(data, 'chunk', `${game}_${version}.json`), snapshot)
  await json(path.join(data, 'chunk', `${game}_${version}.index.json`), { schema: 2, fingerprint, files: { [file]: { size: 4, md5: digest(good), url_prefix: 'https://autopatchcn.juequling.com/chunk', chunks: [chunk] } } })
  await json(path.join(data, 'predownload', `${game}.json`), { tags: [tag], build_id: 'x', predownload_version: version, diffs: { [tag]: { entries: { added: [{ file, size: 4, md5: digest(good) }] } } } })
  const resultFile = path.join(dir, 'downloads', game, version, 'x', file)
  await write(resultFile, 'bad!')
  let abortDuringFetch = null
  stubFetch(t, async () => {
    abortDuringFetch?.abort()
    return new Response(compressed)
  })
  await assert.rejects(downloadPredownloadFiles(game, data, { tag: 'bad', files: [file] }), /tag/)
  await assert.rejects(downloadPredownloadFiles(game, data, { tag, buildId: 'stale', files: [file] }), /已刷新/)
  const result = await downloadPredownloadFiles(game, data, { tag, files: [file] })
  assert.equal(result.ok[0].skipped, undefined)
  assert.equal(await fs.readFile(resultFile, 'utf8'), 'good')
  await write(resultFile, 'bad!')
  const [a, b] = await Promise.all([downloadPredownloadFiles(game, data, { tag, files: [file] }), downloadPredownloadFiles(game, data, { tag, files: [file] })])
  assert.ok(a.ok.length && b.ok.length)
  assert.equal(await fs.readFile(resultFile, 'utf8'), 'good')
  assert.deepEqual(await fs.readdir(path.dirname(resultFile)), [file])
  await write(resultFile, 'bad!')
  abortDuringFetch = new AbortController()
  await assert.rejects(downloadPredownloadFiles(game, data, { tag, files: [file], signal: abortDuringFetch.signal }), { name: 'AbortError' })
  assert.equal(await fs.readFile(resultFile, 'utf8'), 'bad!')
  assert.deepEqual(await fs.readdir(path.dirname(resultFile)), [file])
})

test('same-tag USM history removes phantom entries and restores previous content', async (t) => {
  const dir = await fixture(t), game = 'nap'
  const entry = (remoteName, value) => JSON.stringify({ remoteName, md5: digest(value), fileSize: value.length })
  const old = entry('stable.usm', 'old')
  await write(path.join(dir, game, '1.0.0', 'pkg_version'), `${old}\n`)
  const list = path.join(dir, game, '2.0.0', 'pkg_version')
  await write(list, `${entry('stable.usm', 'changed')}\n${entry('temporary.usm', 'new')}\n`)
  await updateUsmHistory(game, dir)
  await write(list, `${old}\n`)
  await updateUsmHistory(game, dir)
  const history = JSON.parse(await fs.readFile(path.join(dir, 'usm', 'nap_history.json'), 'utf8'))
  assert.equal(history['temporary.usm'], undefined)
  assert.deepEqual(history['stable.usm'].versions.map(v => v.version), ['1.0.0'])
  assert.equal(history['stable.usm'].versions[0].md5, digest('old'))
})

test('CDN redirect and filesystem path validation reject out-of-scope destinations', async (t) => {
  let calls = 0
  stubFetch(t, async () => { calls++; return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }) })
  await assert.rejects(fetchCdn('https://autopatchcn.juequling.com/a'), /CDN/)
  assert.equal(calls, 1)
  assert.equal(isSafeRelPath('a/../b'), false)
  assert.equal(isSafeRelPath('NUL.usm'), false)
  const dir = await fixture(t)
  await assert.rejects(safeOutputPath(dir, '../outside.bin'), /路径/)
})

test('HTTP service rejects foreign Host and Origin, malformed bodies and implements byte ranges', async (t) => {
  const dir = await fixture(t)
  await write(path.join(dir, 'test.txt'), '0123456789')
  const child = spawn(process.execPath, [path.join(root, 'server/server.mjs'), '--port', '0', '--data', dir], { windowsHide: true })
  t.after(async () => { if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)) } })
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server timeout')), 10000)
    child.on('error', reject)
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)) })
    child.stdout.on('data', bytes => { const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(bytes)); if (match) { clearTimeout(timer); resolve(Number(match[1])) } })
    child.stderr.on('data', bytes => process.stderr.write(bytes))
  })
  function request(urlPath, headers = {}, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: body == null ? 'GET' : 'POST', headers }, res => {
        let contents = ''
        res.setEncoding('utf8')
        res.on('data', data => { contents += data })
        res.on('end', () => resolve({ status: res.statusCode, range: res.headers['content-range'], contents }))
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  assert.equal((await request('/api/games', { Host: 'foreign.invalid' })).status, 403)
  assert.equal((await request('/api/games', { Origin: 'https://foreign.invalid' })).status, 403)
  assert.equal((await request('/api/games')).status, 200)
  assert.equal((await request('/api/predownload-download/nap', {}, '{bad')).status, 400)
  assert.deepEqual(await request('/test.txt', { Range: 'bytes=-3' }), { status: 206, range: 'bytes 7-9/10', contents: '789' })
  assert.equal((await request('/test.txt', { Range: 'bytes=99-' })).status, 416)
})
