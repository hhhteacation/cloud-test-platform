const TOKEN_CHARACTER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]$/
const FORM_DATA = /^[ \t]*multipart\/form-data(?=$|[^!#$%&'*+.^_`|~0-9A-Za-z-])/i
const BOUNDARY = /^[0-9A-Za-z'()+_,./:=? -]{0,69}[0-9A-Za-z'()+_,./:=?-]$/

/**
 * Returns true for non-multipart requests. Multipart requests must contain
 * exactly one valid boundary, with a maximum length of 70 ASCII characters.
 */
export function hasValidMultipartBoundary(contentType: string | undefined): boolean {
  if (!contentType) return true

  const mediaType = FORM_DATA.exec(contentType)
  if (!mediaType) return true
  // HTTP optional whitespace is SP/HTAB, not arbitrary trim() whitespace.
  if (/[^\t\x20-\x7e]/.test(contentType)) return false

  let index = mediaType[0].length
  let boundary: string | undefined

  const skipWhitespace = () => {
    while (contentType[index] === ' ' || contentType[index] === '\t') index += 1
  }
  const readToken = () => {
    const start = index
    while (index < contentType.length && TOKEN_CHARACTER.test(contentType[index])) index += 1
    return contentType.slice(start, index)
  }

  skipWhitespace()
  while (index < contentType.length) {
    if (contentType[index] !== ';') return false
    index += 1
    skipWhitespace()

    const name = readToken().toLowerCase()
    if (!name) return false
    // Busboy also recognizes continuation-like names as boundary parameters.
    // Reject every extended form instead of validating a different value.
    if (name.startsWith('boundary*')) return false

    skipWhitespace()
    if (contentType[index] !== '=') return false
    index += 1
    skipWhitespace()

    let value: string
    if (contentType[index] === '"') {
      index += 1
      const start = index
      while (index < contentType.length && contentType[index] !== '"') {
        if (contentType[index] === '\t') return false
        if (contentType[index] === '\\') {
          index += 1
          if (index >= contentType.length || contentType[index] === '\t') return false
        }
        index += 1
      }
      if (index >= contentType.length) return false
      value = contentType.slice(start, index)
      index += 1
    } else {
      value = readToken()
      if (!value) return false
    }

    if (name === 'boundary') {
      if (boundary !== undefined) return false
      // No escape/percent decoding: only literal MIME boundary characters.
      if (!BOUNDARY.test(value)) return false
      boundary = value
    }
    skipWhitespace()
    if (index < contentType.length && contentType[index] !== ';') return false
  }

  return boundary !== undefined
}
