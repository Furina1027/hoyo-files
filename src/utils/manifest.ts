import type { ParsedManifest } from '@/types'
import { md5 } from '@noble/hashes/legacy.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import protobuf from 'protobufjs/light'
import { ZSTDDecoder } from 'zstddec'
import { getManifest, setManifest } from './idb'

const root = new protobuf.Root()

root.add(
  new protobuf.Type('Chunk')
    .add(new protobuf.Field('id', 1, 'string'))
    .add(new protobuf.Field('checksum', 2, 'string'))
    .add(new protobuf.Field('offset', 3, 'int64'))
    .add(new protobuf.Field('compressedSize', 4, 'int64'))
    .add(new protobuf.Field('uncompressedSize', 5, 'int64'))
    .add(new protobuf.Field('compressedChecksum', 7, 'string')),
)

root.add(
  new protobuf.Type('File')
    .add(new protobuf.Field('path', 1, 'string'))
    .add(new protobuf.Field('chunks', 2, 'Chunk', 'repeated'))
    .add(new protobuf.Field('isFolder', 3, 'bool'))
    .add(new protobuf.Field('size', 4, 'int64'))
    .add(new protobuf.Field('checksum', 5, 'string')),
)

root.add(
  new protobuf.Type('Manifest')
    .add(new protobuf.Field('files', 1, 'File', 'repeated')),
)

const ManifestMsg = root.lookupType('Manifest')

let zstdDecoder: Promise<ZSTDDecoder> | null = null

async function getDecoder(): Promise<ZSTDDecoder> {
  if (!zstdDecoder) {
    const decoder = new ZSTDDecoder()
    zstdDecoder = decoder.init().then(() => decoder).catch((error) => {
      zstdDecoder = null
      throw error
    })
  }
  return zstdDecoder
}

export async function parseManifestBinary(data: Uint8Array, uncompressedSize: number, checksum?: string): Promise<ParsedManifest> {
  const compressed = data[0] === 0x28 && data[1] === 0xB5 && data[2] === 0x2F && data[3] === 0xFD
  const decompressed = compressed ? (await getDecoder()).decode(data, uncompressedSize) : data
  if (decompressed.length !== uncompressedSize || (checksum && bytesToHex(md5(decompressed)) !== checksum.toLowerCase()))
    throw new Error('Manifest 大小或 MD5 校验失败')
  const msg = ManifestMsg.decode(decompressed)
  return ManifestMsg.toObject(msg, {
    longs: Number,
    defaults: true,
    arrays: true,
    objects: true,
  }) as ParsedManifest
}

export async function fetchAndParseManifest(
  url: string,
  cacheKey: string,
  uncompressedSize: number,
  signal?: AbortSignal,
  checksum?: string,
): Promise<ParsedManifest> {
  signal?.throwIfAborted()
  cacheKey = `v2:${checksum ?? ''}:${cacheKey}`
  const cached = await getManifest(cacheKey)
  signal?.throwIfAborted()
  if (cached)
    return cached

  const res = await fetch(url, { signal })
  if (!res.ok)
    throw new Error(`Manifest 下载失败：${res.status}`)

  const buffer = await res.arrayBuffer()
  const parsed = await parseManifestBinary(new Uint8Array(buffer), uncompressedSize, checksum)
  signal?.throwIfAborted()

  // 大小用未压缩字节数估算即可。原来 JSON.stringify 整个 parsed 只为估个大小,
  // 几十 MB 的清单 stringify 一次要几百 ms, 而这里每次缓存新 manifest 都会发生。
  const size = Math.max(uncompressedSize, 1024)
  await setManifest(cacheKey, parsed, size)

  return parsed
}
