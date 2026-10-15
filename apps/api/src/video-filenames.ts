/** Download names are independent of internal input.mp4 / output.mp4 storage paths. */
export function safeVideoFileName(name: string, fallback = 'video.mp4') {
  const basename = name.replace(/\\/g, '/').split('/').pop() ?? ''
  const safe = basename.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
  return !safe || /^\.+$/.test(safe) ? fallback : safe
}

export function outputVideoFileName(manufacturer: string, model: string, originalName: string) {
  const devicePart = (value: string) => safeVideoFileName(value, 'UNKNOWN').trim().replace(/\s+/g, '_') || 'UNKNOWN'
  const stem = safeVideoFileName(originalName, 'input.mp4').replace(/\.mp4$/i, '')
  return `${devicePart(manufacturer)}_${devicePart(model)}_${stem}_stabilized.mp4`
}

export function videoContentDisposition(kind: 'inline' | 'attachment', name: string) {
  const filename = safeVideoFileName(name)
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}
