/** 简单 RFC4180 CSV 解析：支持引号包裹、转义引号、字段内换行、CRLF、BOM。返回表头 + 行对象。 */

export function parseCsvRows(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
      continue
    }
    if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field)
      field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else if (c !== '\r') field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    if (row.length > 1 || row[0] !== '') rows.push(row)
  }
  return rows
}

export function parseCsvObjects(text: string): Array<Record<string, string>> {
  const table = parseCsvRows(text)
  if (table.length === 0) return []
  const head = table[0].map((h) => h.trim())
  return table.slice(1).map((r) => {
    const o: Record<string, string> = {}
    for (let i = 0; i < head.length; i++) o[head[i]] = (r[i] ?? '').trim()
    return o
  })
}

export function csvNum(v: string | undefined | null): number | null {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

export function csvDateCompact(v: string | undefined | null): string | null {
  const s = String(v ?? '').trim().replace(/-/g, '')
  return /^\d{8}$/.test(s) ? s : null
}
