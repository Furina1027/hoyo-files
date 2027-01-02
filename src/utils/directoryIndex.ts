export interface IndexedFile {
  remoteName: string
  changeType: string
  sourceA?: { fileSize?: number } | null
  sourceB?: { fileSize?: number } | null
}

export interface DiffFolderStats {
  added: number
  changed: number
  deleted: number
  sizeDelta: number
}

export interface DirectoryNode<T extends IndexedFile = IndexedFile> {
  folders: Set<string>
  files: T[]
  totalSize: number
  diffStats: DiffFolderStats
}

/**
 * 为文件列表建立目录索引: 每条文件只更新它的祖先目录, 不再对每个文件夹反复
 * 扫描完整列表。根目录 key 为空字符串, 其余为以 / 连接的相对目录。
 */
export function buildDirectoryIndex<T extends IndexedFile>(files: T[]): Map<string, DirectoryNode<T>> {
  const nodes = new Map<string, DirectoryNode<T>>()
  function nodeFor(path: string) {
    let node = nodes.get(path)
    if (!node) {
      node = { folders: new Set(), files: [], totalSize: 0, diffStats: { added: 0, changed: 0, deleted: 0, sizeDelta: 0 } }
      nodes.set(path, node)
    }
    return node
  }
  for (const file of files) {
    const segments = file.remoteName.split('/')
    let directory = ''
    for (const segment of segments.slice(0, -1)) {
      const parent = nodeFor(directory)
      parent.folders.add(segment)
      directory = directory ? `${directory}/${segment}` : segment
      const node = nodeFor(directory)
      node.totalSize += file.sourceA?.fileSize ?? 0
      const stats = node.diffStats
      if (file.changeType === 'added')
        stats.added++
      else if (file.changeType === 'changed')
        stats.changed++
      else if (file.changeType === 'deleted')
        stats.deleted++
      if (file.changeType !== 'unchanged')
        stats.sizeDelta += (file.sourceB?.fileSize ?? 0) - (file.sourceA?.fileSize ?? 0)
    }
    nodeFor(directory).files.push(file)
  }
  return nodes
}
