// MongoBlobStorage: uploads kept in MongoDB (one collection, chunked) so they survive an ephemeral host disk.
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MongoBlobStorage } from '../src/providers/storage.js'
import { useSeededDb } from './helpers.js'

describe('MongoBlobStorage', () => {
  useSeededDb()
  const s = new MongoBlobStorage()

  it('round-trips small and multi-chunk files via get and stream, then deletes', async () => {
    const small = Buffer.from('hello dexter')
    const big = randomBytes(MongoBlobStorage.CHUNK * 2 + 1234)
    expect(await s.put('t/small.txt', small, 'text/plain')).toEqual({ key: 't/small.txt', size: small.length })
    await s.put('t/big.bin', big, 'application/octet-stream')
    expect((await s.get('t/small.txt')).equals(small)).toBe(true)
    expect((await s.get('t/big.bin')).equals(big)).toBe(true)
    const chunks: Buffer[] = []
    for await (const c of s.stream('t/big.bin')) chunks.push(c as Buffer)
    expect(chunks.length).toBe(3)
    expect(Buffer.concat(chunks).equals(big)).toBe(true)
    await s.put('t/small.txt', Buffer.from('v2'), 'text/plain') // overwrite replaces all chunks
    expect((await s.get('t/small.txt')).toString()).toBe('v2')
    await s.delete('t/big.bin')
    await expect(s.get('t/big.bin')).rejects.toThrow(/not found/)
  })

  it('rejects unsafe keys', async () => {
    await expect(s.put('../escape', Buffer.from('x'), 'text/plain')).rejects.toThrow(/Invalid storage key/)
  })
})
