import { describe, it, expect } from 'vitest'
import { directoryOf, joinPath, localImagePath, resolveImageSrc } from './localImages'

const asset = (p: string) => `asset://localhost/${encodeURIComponent(p)}`

describe('localImagePath', () => {
  it('resolves relative paths against the document folder (POSIX)', () => {
    expect(localImagePath('images/a.png', '/home/me/notes/doc.md')).toBe('/home/me/notes/images/a.png')
    expect(localImagePath('./a.png', '/home/me/notes/doc.md')).toBe('/home/me/notes/a.png')
    expect(localImagePath('../shared/a.png', '/home/me/notes/doc.md')).toBe('/home/me/shared/a.png')
  })

  it('resolves relative paths against the document folder (Windows)', () => {
    expect(localImagePath('images/a.png', 'C:\\Users\\me\\doc.md')).toBe('C:\\Users\\me\\images\\a.png')
    expect(localImagePath('..\\..\\..\\a.png', 'C:\\Users\\me\\doc.md')).toBe('C:\\a.png')
  })

  it('decodes percent-encoding and angle brackets', () => {
    expect(localImagePath('my%20pic.png', '/d/doc.md')).toBe('/d/my pic.png')
    expect(localImagePath('<my pic.png>', '/d/doc.md')).toBe('/d/my pic.png')
  })

  it('passes absolute paths through', () => {
    expect(localImagePath('/tmp/a.png', undefined)).toBe('/tmp/a.png')
    expect(localImagePath('C:\\pics\\a.png', undefined)).toBe('C:\\pics\\a.png')
    expect(localImagePath('D:/pics/a.png', undefined)).toBe('D:/pics/a.png')
  })

  it('turns file: URLs into paths', () => {
    expect(localImagePath('file:///home/me/a%20b.png', undefined)).toBe('/home/me/a b.png')
    expect(localImagePath('file:///C:/pics/a.png', undefined)).toBe('C:/pics/a.png')
  })

  it('leaves web URLs and unresolvable relatives alone', () => {
    expect(localImagePath('https://example.com/a.png', '/d/doc.md')).toBeNull()
    expect(localImagePath('data:image/png;base64,AAAA', '/d/doc.md')).toBeNull()
    expect(localImagePath('//cdn.example.com/a.png', '/d/doc.md')).toBeNull()
    expect(localImagePath('images/a.png', undefined)).toBeNull()
  })
})

describe('resolveImageSrc', () => {
  it('converts local paths when a converter is available', () => {
    expect(resolveImageSrc('a.png', '/d/doc.md', asset)).toBe(asset('/d/a.png'))
    expect(resolveImageSrc('https://x.test/a.png', '/d/doc.md', asset)).toBe('https://x.test/a.png')
  })

  it('is a no-op without a converter (web build)', () => {
    expect(resolveImageSrc('a.png', '/d/doc.md', null)).toBe('a.png')
  })
})

describe('path helpers', () => {
  it('directoryOf', () => {
    expect(directoryOf('/a/b/c.md')).toBe('/a/b')
    expect(directoryOf('C:\\a\\c.md')).toBe('C:\\a')
    expect(directoryOf('c.md')).toBe('')
  })

  it('joinPath keeps UNC roots', () => {
    expect(joinPath('\\\\server\\share\\dir', '..\\..\\x.png')).toBe('\\\\server\\share\\x.png')
  })
})

describe('previewImageSrc (web build)', () => {
  it('keeps web and data URLs and drops unsafe or unresolvable ones', async () => {
    const { previewImageSrc } = await import('./localImages')
    expect(previewImageSrc('https://x.test/a.png')).toBe('https://x.test/a.png')
    expect(previewImageSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')
    expect(previewImageSrc('javascript:alert(1)')).toBe('')
    expect(previewImageSrc('images/a.png')).toBe('')
    expect(previewImageSrc('https://x.test/a"b<c>.png')).toBe('https://x.test/a%22b%3Cc%3E.png')
  })
})
