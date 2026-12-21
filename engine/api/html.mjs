import fs from 'node:fs'
import path from 'node:path'
import { check, safe } from './fs.mjs'
import { types } from './previews.mjs'

// Keep the input tags intact apart from their local resource URLs. This
// preserves defer, media and type without injecting file contents as markup.
async function embed(root, entry, tag, name, put) {
  const attributes = /[\s/]+([^\s"'=<>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g
  const seen = new Set(), urls = []
  let rel
  for (const match of tag.matchAll(attributes)) {
    const attr = match[1].toLowerCase(), value = match[2]
    const text = value && /^["']/.test(value) ? value.slice(1,-1) : value
    if (attr === 'rel') rel = text
    if (!['src','href','poster','srcset'].includes(attr)) continue
    check(!seen.has(attr), 400, 'Duplicate resource attribute')
    seen.add(attr)
    if (!text) continue
    const end = match.index + match[0].length
    urls.push({attr, text, end, start:end-value.length})
  }
  let cursor = 0
  for (const {attr,text,start,end} of urls) {
    if (attr === 'href' && (name !== 'link' || !/\b(?:stylesheet|icon)\b/i.test(rel))) continue
    if (attr === 'src' && !['script','img','source','audio','video'].includes(name)) continue
    await put(tag.slice(cursor,start) + '"')
    if (attr === 'srcset') {
      let offset = 0
      // A data URL contains a comma. Other candidates may be comma-separated
      // with or without whitespace. Reject malformed descriptors.
      const candidates = /[\s,]*(data:[^\s]+|[^\s,]+)(?:\s+(\d+w|(?:\d*\.)?\d+x))?\s*(?:,|$)/igy
      while (offset < text.length) {
        const m = candidates.exec(text)
        check(m && m.index === offset)
        if (offset) await put(', ')
        await resourceURL(root,entry,m[1],put)
        if (m[2]) await put(' ' + m[2])
        offset = candidates.lastIndex
      }
    } else await resourceURL(root,entry,text.trim(),put)
    await put('"')
    cursor = end
  }
  await put(tag.slice(cursor))
}

async function resourceURL(root,entry,url,put) {
  if (!url || /^(?:[a-z][\w+.-]*:|\/\/|#|\?)/i.test(url)) return put(url.replaceAll('"','&quot;'))
  const resource = decodeURIComponent(url.split(/[?#]/,1)[0])
  const relative = resource.startsWith('/') ? resource.slice(1) : path.join(path.dirname(entry), resource)
  const file = safe(root, relative)
  const type = types[path.extname(relative).toLowerCase().slice(1)]
  check(typeof type === 'string' && fs.statSync(file).isFile(), 415)
  await put('data:' + type.split(';')[0] + ';base64,')
  let rest = Buffer.alloc(0)
  for await (let data of fs.createReadStream(file, { flags: fs.constants.O_NOFOLLOW })) {
    if (rest.length) data = Buffer.concat([rest,data])
    const limit = data.length - data.length % 3
    await put(data.toString('base64',0,limit))
    rest = data.subarray(limit)
  }
  await put(rest.toString('base64'))
}

export async function html(root, entry, put) {
  const file = safe(root, entry)
  check(fs.statSync(file).isFile())
  // Carry an unfinished opening tag or closing delimiter across input chunks.
  let buffer = '', close
  for await (const chunk of fs.createReadStream(file, { encoding:'utf8', flags:fs.constants.O_NOFOLLOW })) {
    buffer += chunk
    while (buffer) {
      if (close) {
        const match = close.exec(buffer)
        const end = match ? match.index + match[0].length : Math.max(0, buffer.length - 32)
        if (end) await put(buffer.slice(0,end))
        buffer = buffer.slice(end)
        if (!match) break
        close = undefined
        continue
      }
      const start = buffer.indexOf('<')
      if (start < 0) { await put(buffer); buffer = ''; break }
      if (start) { await put(buffer.slice(0,start)); buffer = buffer.slice(start) }
      if (buffer.startsWith('<!--')) { close = /-->/; continue }
      const match = /^<([a-z][\w:.-]*(?=[\s/>])|[!?/])(?:[^<>"']|"[^"]*"|'[^']*')*>/i.exec(buffer)
      if (!match) {
        if (buffer.length < 65536 && !/^<[^a-z!?/]/i.test(buffer)) break
        check(!/^<[a-z]/i.test(buffer), 400, 'Malformed or oversized tag')
        await put('<')
        buffer = buffer.slice(1)
        continue
      }
      const tag = match[0], name = match[1].toLowerCase()
      if (/^[a-z]/.test(name)) await embed(root,entry,tag,name,put)
      else await put(tag)
      if (['script','style','textarea','title'].includes(name)) close = new RegExp('</' + name + '\\s*>','i')
      buffer = buffer.slice(tag.length)
    }
  }
  if (buffer) await put(buffer)
}
