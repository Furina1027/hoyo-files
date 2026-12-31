export function virtualRange(count: number, scrollTop: number, height: number, rowHeight: number, overscan = 8) {
  const totalHeight = count * rowHeight
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, totalHeight - height))
  const start = Math.max(0, Math.floor(top / rowHeight) - overscan)
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan)
  return { start, end, before: start * rowHeight, after: (count - end) * rowHeight }
}
