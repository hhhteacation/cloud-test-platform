import { describe, expect, it } from 'vitest'

import { hasValidMultipartBoundary } from './multipart-boundary.js'

describe('multipart boundary validation', () => {
  it.each([
    undefined, 'application/json', 'text/plain', 'multipart/mixed; boundary=other',
    'multipart/form-data-other; boundary=other',
  ])('leaves non-form-data content types unchanged: %s', contentType => {
    expect(hasValidMultipartBoundary(contentType)).toBe(true)
  })

  it.each([
    'multipart/form-data; boundary=a',
    'multipart/form-data; boundary=----WebKitFormBoundaryabc123',
    `multipart/form-data; boundary=${'a'.repeat(70)}`,
    'multipart/form-data; boundary="internal space"',
    'multipart/form-data; boundary="a\'()+_,-./:=?z"',
    'Multipart/Form-Data; BOUNDARY="Case-Sensitive"; charset=utf-8',
    '\tmultipart/form-data\t; boundary\t=\t"fixture"\t',
    'multipart/form-data; note="semicolon; boundary=ignored"; boundary=real',
  ])('accepts an unambiguous legal boundary: %s', contentType => {
    expect(hasValidMultipartBoundary(contentType)).toBe(true)
  })

  it.each([
    'multipart/form-data',
    'multipart/form-data; charset=utf-8',
    'multipart/form-data; boundary=',
    'multipart/form-data; boundary=""',
    `multipart/form-data; boundary=${'a'.repeat(71)}`,
    `multipart/form-data; boundary=${'a'.repeat(252)}`,
    'multipart/form-data; boundary=first; boundary=second',
    'multipart/form-data; boundary=first; BOUNDARY=first',
    "multipart/form-data; boundary*=utf-8''other; boundary=real",
    'multipart/form-data; boundary*0=other; boundary=real',
    'multipart/form-data; boundary*0*=other; boundary=real',
    'multipart/form-data; boundary=real; BOUNDARY*1=other',
    'multipart/form-data; boundary="unterminated',
    'multipart/form-data; boundary="fixture"garbage',
    'multipart/form-data; boundary="fixture;other"',
    'multipart/form-data; boundary="trailing "',
    'multipart/form-data; boundary="back\\slash"',
    'multipart/form-data; boundary="non-ascii-中"',
    'multipart/form-data; boundary="tab\there"',
    'multipart/form-data; boundary="fixture"; note="\x00"',
    'multipart/form-data; boundary="fixture"; note="\x7f"',
    'multipart/form-data; boundary="fixture"; note="\x01"',
    'multipart/form-data; boundary=fixture\r\n',
    'multipart/form-data; boundary=fixture\v',
    'multipart/form-data; boundary=fixture;',
    'multipart/form-data; boundary=fixture; flag',
    'multipart/form-data; boundary=fixture; note="unterminated',
    'multipart/form-data; boundary=fixture; note="ok"garbage',
    'multipart/form-data; boundary=fixture, boundary=second',
    'multipart/form-data boundary=fixture',
  ])('rejects malformed or ambiguous headers: %s', contentType => {
    expect(hasValidMultipartBoundary(contentType)).toBe(false)
  })
})
