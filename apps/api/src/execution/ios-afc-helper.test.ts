import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runProcess } from '../process.js'

describe('trusted Python AFC helper (device library stubbed)', () => {
  it('确认缺失、传输/权限错误和 service.close 失败使用不同退出语义', async () => {
    const result = await runProcess('python3', ['-B', path.resolve('scripts/tests/test_ios_afc.py')], { timeoutMs: 10_000 })
    expect(result.code).toBe(0)
    expect(result.stderr).toMatch(/Ran [1-9]\d* tests/)
    expect(result.stderr).toContain('OK')
  })
})
