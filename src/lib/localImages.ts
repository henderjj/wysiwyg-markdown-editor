import { convertFileSrc } from '@tauri-apps/api/core'
import { isTauri } from './tauri'

/**
 * Display-time resolution of relative and local image paths.
 *
 * The image node's `src` attribute always keeps exactly what the markdown
 * says (`images/a.png`, `C:\pics\a.png`, `file:///...`), so saving writes the
 * path back unchanged. Only the `<img>` element in the editor's node view (and
 * the print iframe) is pointed at a URL the webview can load: in the Tauri
 * build that is the asset protocol (`convertFileSrc`), with relative paths
 * resolved against the open document's folder.
 *
 * The plain web build has no way to read files next to the document -- it
 * never learns the document's folder -- so there srcs pass through unchanged.
 */

/** Matches a URL scheme such as `https:` or `data:`, but not a Windows drive `C:`. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]+:/i
const WINDOWS_ABS_RE = /^[a-z]:[\\/]/i

/** Folder that contains `filePath`, keeping its own separator style. */
export function directoryOf(filePath: string): string {
  const i = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return i < 0 ? '' : filePath.slice(0, i)
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\\\') || WINDOWS_ABS_RE.test(p)
}

/** Join and normalise `.`/`..` segments. Uses `\` if the base does. */
export function joinPath(baseDir: string, relative: string): string {
  const sep = baseDir.includes('\\') && !baseDir.includes('/') ? '\\' : '/'
  const parts = `${baseDir}/${relative}`.split(/[\\/]+/)
  const leadingSlash = baseDir.startsWith('/')
  const uncPrefix = baseDir.startsWith('\\\\') || baseDir.startsWith('//')
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      // Never climb above the drive / root segment.
      const floor = uncPrefix ? 2 : WINDOWS_ABS_RE.test(baseDir) ? 1 : 0
      if (out.length > floor) out.pop()
      continue
    }
    out.push(part)
  }
  const joined = out.join(sep)
  if (uncPrefix) return sep + sep + joined
  return leadingSlash ? sep + joined : joined
}

function safeDecode(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

/**
 * Turn a markdown image `src` into a local filesystem path, or `null` when it
 * is a URL that should be used as-is (http, data, blob, ...) or a relative
 * path with no document folder to resolve against.
 */
export function localImagePath(src: string, documentPath: string | undefined): string | null {
  let s = src.trim()
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
  if (!s || s.startsWith('#') || s.startsWith('//')) return null

  if (/^file:/i.test(s)) {
    // file:///C:/x.png -> C:/x.png, file:///home/x.png -> /home/x.png,
    // file://server/share/x.png -> //server/share/x.png
    let rest = s.replace(/^file:/i, '')
    if (rest.startsWith('///')) rest = rest.slice(2)
    if (/^\/[a-z]:[\\/]/i.test(rest)) rest = rest.slice(1)
    return safeDecode(rest.split(/[?#]/)[0])
  }
  if (SCHEME_RE.test(s)) return null

  const path = safeDecode(s.split(/[?#]/)[0])
  if (isAbsolutePath(path)) return path
  if (!documentPath) return null
  return joinPath(directoryOf(documentPath), path)
}

/**
 * The URL the webview should load for an image `src`. `convert` maps a
 * filesystem path to a loadable URL (the asset protocol in Tauri); without it
 * the src is returned unchanged.
 */
export function resolveImageSrc(
  src: string,
  documentPath: string | undefined,
  convert: ((path: string) => string) | null,
): string {
  if (!convert) return src
  const path = localImagePath(src, documentPath)
  return path === null ? src : convert(path)
}

// --- Live state: the active document's path and the images showing it ---

let currentDocumentPath: string | undefined
const refreshers = new Set<() => void>()

function converter(): ((path: string) => string) | null {
  return isTauri() ? (p: string) => convertFileSrc(p) : null
}

/** URL to show for `src` in the current document. */
export function displayImageSrc(src: string): string {
  return resolveImageSrc(src, currentDocumentPath, converter())
}

/**
 * Set the folder relative images resolve against (the active document's file
 * path, or undefined for an unsaved document). Images already in the editor
 * are re-pointed when it changes, e.g. after Save As or a tab switch.
 */
export function setImageDocumentPath(path: string | undefined): void {
  if (path === currentDocumentPath) return
  currentDocumentPath = path
  refreshers.forEach(refresh => refresh())
}

/** Register an image node view to re-resolve its src when the path changes. */
export function onImageBaseChange(refresh: () => void): () => void {
  refreshers.add(refresh)
  return () => { refreshers.delete(refresh) }
}

/** Rewrite every `<img src>` in an HTML fragment to its displayable URL (for printing). */
export function resolveImageSourcesInHtml(html: string): string {
  if (!converter() || !html.includes('<img')) return html
  const parsed = new DOMParser().parseFromString(`<div id="img-root">${html}</div>`, 'text/html')
  const root = parsed.getElementById('img-root')
  if (!root) return html
  root.querySelectorAll('img[src]').forEach(img => {
    img.setAttribute('src', displayImageSrc(img.getAttribute('src') || ''))
  })
  return root.innerHTML
}

/** Schemes an image preview may load: web, inline data, and the local-file asset protocol. */
const PREVIEW_SAFE_RE = /^(?:https?:|data:image\/|blob:|asset:)/i

/**
 * `displayImageSrc()` for a src typed into a form (the image dialog preview).
 * Anything that doesn't resolve to a known-safe scheme -- `javascript:`, a bare
 * relative path in the web build -- yields '' so it is never loaded. HTML
 * metacharacters are percent-encoded, which leaves a valid URL unchanged in
 * meaning and is what CodeQL's js/xss-through-dom recognises as escaping.
 */
export function previewImageSrc(src: string): string {
  const url = displayImageSrc(src)
  if (!PREVIEW_SAFE_RE.test(url)) return ''
  return url
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/"/g, '%22')
    .replace(/'/g, '%27')
}
