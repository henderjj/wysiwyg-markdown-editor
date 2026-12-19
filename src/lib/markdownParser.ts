/**
 * Parse Markdown to HTML for importing into the editor
 * This is a simple parser for GFM - handles common elements
 */

import { ENTITY_PATTERN, decodeEntity } from './htmlEntities'

interface ParseState {
  inCodeBlock: boolean
  codeBlockLang: string
  codeBlockContent: string[]
  inList: boolean
  listType: 'ul' | 'ol' | 'task' | null
  listIndent: number
  inBlockquote: boolean
  blockquoteLines: string[]
  blockquoteWasClosed: boolean
  inTable: boolean
  tableRows: string[][]
  hasTableHeader: boolean
}

/**
 * CommonMark ASCII punctuation — the characters a backslash can escape.
 * Shared with the MarkdownEscape editor extension so import, export, and
 * typing all agree on what `\X` means. Must stay in sync with the escape
 * regex in parseInline() (pinned by a test in markdownRoundtrip.test.ts).
 */
export const ESCAPABLE_PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'

// Normalize common language aliases to their canonical lowlight names
const languageAliases: Record<string, string> = {
  'c#': 'csharp',
  'cs': 'csharp',
  'c++': 'cpp',
  'js': 'javascript',
  'ts': 'typescript',
  'py': 'python',
  'rb': 'ruby',
  'sh': 'bash',
  'zsh': 'bash',
  'yml': 'yaml',
  'html': 'xml',
  'htm': 'xml',
  'objc': 'objectivec',
  'objective-c': 'objectivec',
  'vb': 'vbnet',
  'ps1': 'powershell',
  'ps': 'powershell',
  'pwsh': 'powershell',
}

function normalizeLanguage(lang: string): string {
  const lower = lang.toLowerCase().trim()
  return languageAliases[lower] || lower
}

export function markdownToHtml(markdown: string): string {
  // Normalize line endings (CRLF → LF), strip UTF-8 BOM, and replace raw NUL
  // bytes (CommonMark mandates U+FFFD; NUL would collide with the \x00-framed
  // placeholders used in parseInline)
  const normalized = markdown.replace(/\0/g, '�').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  const lines = normalized.split('\n')
  const result: string[] = []
  const state: ParseState = {
    inCodeBlock: false,
    codeBlockLang: '',
    codeBlockContent: [],
    inList: false,
    listType: null,
    listIndent: 0,
    inBlockquote: false,
    blockquoteLines: [],
    blockquoteWasClosed: false,
    inTable: false,
    tableRows: [],
    hasTableHeader: false,
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // Handle code blocks
    if (line.startsWith('```')) {
      if (state.inCodeBlock) {
        // End code block
        const code = escapeHtml(state.codeBlockContent.join('\n'))
        const langClass = state.codeBlockLang ? ` class="language-${state.codeBlockLang}"` : ''
        result.push(`<pre><code${langClass}>${code}</code></pre>`)
        state.inCodeBlock = false
        state.codeBlockLang = ''
        state.codeBlockContent = []
      } else {
        // Start code block
        closeList(result, state)
        closeTable(result, state)
        state.inCodeBlock = true
        state.codeBlockLang = normalizeLanguage(line.slice(3).trim())
      }
      continue
    }

    if (state.inCodeBlock) {
      state.codeBlockContent.push(line)
      continue
    }

    // Close blockquote if current line is not a continuation
    if (state.inBlockquote && !line.startsWith('>')) {
      closeBlockquote(result, state)
    }

    // Empty line
    if (line.trim() === '') {
      closeList(result, state)
      closeTable(result, state)
      continue
    }

    // Backslash-escaped block syntax: \# \- \> \+ \* \` \1. etc.
    // Treat as a regular paragraph with the leading backslash removed.
    if (/^\\[#\-+*>`\d!|~]/.test(line)) {
      closeList(result, state)
      closeTable(result, state)
      const content = parseInline(line.slice(1))
      result.push(`<p>${content}</p>`)
      continue
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      closeList(result, state)
      closeTable(result, state)
      const level = headingMatch[1].length
      const content = parseInline(headingMatch[2])
      result.push(`<h${level}>${content}</h${level}>`)
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      closeList(result, state)
      closeTable(result, state)
      result.push('<hr>')
      continue
    }

    // Blockquote (supports multi-line and nested >> syntax)
    if (line.startsWith('>')) {
      closeList(result, state)
      closeTable(result, state)
      if (!state.inBlockquote) {
        // Insert separator between file-sourced separate blockquote groups
        if (state.blockquoteWasClosed) {
          result.push('<p></p>')
        }
        state.blockquoteWasClosed = false
        state.inBlockquote = true
        state.blockquoteLines = []
      }
      // Strip outermost > and optional following space; inner > preserved for recursive nesting
      state.blockquoteLines.push(line.replace(/^>\s?/, ''))
      continue
    }

    // Non-blockquote content clears the blockquote-was-closed flag
    state.blockquoteWasClosed = false

    // Table row (starts with |)
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      closeList(result, state)

      // Check if this is a separator row (contains only |, -, :, and spaces)
      // Match patterns like |---|---| or | --- | --- | or |:---|:---:|
      const trimmedLine = line.trim()
      const isSeparator = /^\|(\s*:?-+:?\s*\|)+$/.test(trimmedLine)

      if (isSeparator) {
        // Mark that we have a header (the previous row was the header)
        state.hasTableHeader = true
        continue
      }

      // Parse the cells. Split on `|` but not on `\|` (an escaped pipe
      // meant as literal cell content) -- a plain .split('|') would break
      // a cell like `foo\|bar` into two cells, silently corrupting the
      // column count. See splitTableRow for the escape-parity rule.
      const cells = splitTableRow(line.trim().slice(1, -1)) // slice removes the row's own leading/trailing |
        .map(cell => cell.trim())

      if (!state.inTable) {
        state.inTable = true
        state.tableRows = []
      }

      state.tableRows.push(cells)
      continue
    } else if (state.inTable) {
      // End of table - output it
      closeTable(result, state)
    }

    // Task list item (allow empty task content with .* instead of .+)
    const taskMatch = line.match(/^(\s*)- \[([ xX])\]\s*(.*)$/)
    if (taskMatch) {
      closeTable(result, state)
      const checked = taskMatch[2].toLowerCase() === 'x'
      const content = parseInline(taskMatch[3])

      if (!state.inList || state.listType !== 'task') {
        closeList(result, state)
        result.push('<ul data-type="taskList">')
        state.inList = true
        state.listType = 'task'
      }

      // TipTap TaskItem expects data-type="taskItem" and data-checked attributes
      const checkedAttr = checked ? 'true' : 'false'
      result.push(`<li data-type="taskItem" data-checked="${checkedAttr}"><label><input type="checkbox"${checked ? ' checked="checked"' : ''}><span></span></label><div><p>${content}</p></div></li>`)
      continue
    }

    // Unordered list item
    const ulMatch = line.match(/^(\s*)([-*+])\s+(.+)$/)
    if (ulMatch) {
      closeTable(result, state)
      const marker = ulMatch[2]
      const content = parseInline(ulMatch[3])

      if (!state.inList || state.listType !== 'ul') {
        closeList(result, state)
        const markerAttr = marker !== '-' ? ` data-marker="${marker}"` : ''
        result.push(`<ul${markerAttr}>`)
        state.inList = true
        state.listType = 'ul'
      }

      result.push(`<li><p>${content}</p></li>`)
      continue
    }

    // Ordered list item
    const olMatch = line.match(/^(\s*)\d+\.\s+(.+)$/)
    if (olMatch) {
      closeTable(result, state)
      const content = parseInline(olMatch[2])

      if (!state.inList || state.listType !== 'ol') {
        closeList(result, state)
        result.push('<ol>')
        state.inList = true
        state.listType = 'ol'
      }

      result.push(`<li><p>${content}</p></li>`)
      continue
    }

    // Regular paragraph
    closeList(result, state)
    closeTable(result, state)
    const content = parseInline(line)
    result.push(`<p>${content}</p>`)
  }

  // Close any remaining open elements
  closeBlockquote(result, state)
  closeList(result, state)
  closeTable(result, state)

  return result.join('\n')
}

function closeList(result: string[], state: ParseState): void {
  if (state.inList) {
    if (state.listType === 'task') {
      result.push('</ul>')
    } else if (state.listType === 'ul') {
      result.push('</ul>')
    } else if (state.listType === 'ol') {
      result.push('</ol>')
    }
    state.inList = false
    state.listType = null
  }
}

/** Does this line start a block-level construct (and therefore must not be
 *  joined with a preceding plain-text line)? */
function isBlockSyntax(line: string): boolean {
  const t = line.trimStart()
  if (t.startsWith('>')) return true                    // nested blockquote
  if (/^#{1,6}\s/.test(t)) return true                  // ATX heading
  if (t.startsWith('```')) return true                   // fenced code
  if (/^[-*+]\s/.test(t)) return true                   // unordered list
  if (/^\d+\.\s/.test(t)) return true                   // ordered list
  if (t.startsWith('|')) return true                     // table row
  if (/^(---+|\*\*\*+|___+)\s*$/.test(t)) return true   // horizontal rule
  return false
}

function closeBlockquote(result: string[], state: ParseState): void {
  if (!state.inBlockquote || state.blockquoteLines.length === 0) {
    state.inBlockquote = false
    state.blockquoteLines = []
    return
  }

  // Merge consecutive plain-text lines into single paragraphs so that only
  // actual blank lines (from bare ">") create <p> boundaries.  This matches
  // standard Markdown paragraph semantics and preserves blank-line info for
  // round-tripping.
  const merged: string[] = []
  let pending: string[] = []
  for (const line of state.blockquoteLines) {
    if (line.trim() === '' || isBlockSyntax(line)) {
      if (pending.length > 0) {
        merged.push(pending.join(' '))
        pending = []
      }
      merged.push(line)
    } else {
      pending.push(line)
    }
  }
  if (pending.length > 0) {
    merged.push(pending.join(' '))
  }

  // Recursively parse the inner content (with outermost > already stripped).
  // This handles headings, lists, nested blockquotes, etc. inside blockquotes.
  const innerMarkdown = merged.join('\n')
  const innerHtml = markdownToHtml(innerMarkdown)
  result.push(`<blockquote>${innerHtml}</blockquote>`)

  state.inBlockquote = false
  state.blockquoteLines = []
  state.blockquoteWasClosed = true
}

/**
 * Splits a table row's cell content on `|`, treating a `|` preceded by an
 * odd number of backslashes as an escaped, literal pipe rather than a column
 * delimiter (so `\|` doesn't split, but `\\|` does -- the leading `\\` is
 * itself an escaped backslash, per CommonMark backslash-escape parity).
 * The escaped `\|` sequence is left intact in the resulting cell text;
 * parseInline() converts it to a literal `|` later, the same as any other
 * backslash escape (`|` is in ESCAPABLE_PUNCTUATION).
 */
function splitTableRow(row: string): string[] {
  const cells: string[] = []
  let current = ''
  let backslashRun = 0

  for (const ch of row) {
    if (ch === '|' && backslashRun % 2 === 0) {
      cells.push(current)
      current = ''
    } else {
      current += ch
    }
    backslashRun = ch === '\\' ? backslashRun + 1 : 0
  }
  cells.push(current)

  return cells
}

function closeTable(result: string[], state: ParseState): void {
  if (state.inTable && state.tableRows.length > 0) {
    result.push('<table>')

    const startDataRow = state.hasTableHeader ? 1 : 0

    // Output header row if we have one
    if (state.hasTableHeader && state.tableRows.length > 0) {
      const headerRow = state.tableRows[0]
      result.push('<tr>')
      for (const cell of headerRow) {
        result.push(`<th><p>${parseInline(cell)}</p></th>`)
      }
      result.push('</tr>')
    }

    // Output data rows
    for (let i = startDataRow; i < state.tableRows.length; i++) {
      const row = state.tableRows[i]
      result.push('<tr>')
      for (const cell of row) {
        result.push(`<td><p>${parseInline(cell)}</p></td>`)
      }
      result.push('</tr>')
    }

    result.push('</table>')
  }

  state.inTable = false
  state.tableRows = []
  state.hasTableHeader = false
}

function parseInline(text: string): string {
  let result = text

  // Protect backslash-escaped characters by replacing them with placeholders.
  // This prevents \* from being interpreted as italic, \# as heading, etc.
  // Runs on the RAW text (before HTML entity escaping) so sequences like \& and
  // \< are recognized. The character class is the full CommonMark ASCII
  // punctuation set (= ESCAPABLE_PUNCTUATION) written as its four contiguous
  // ranges; a backslash before any other character (e.g. C:\Users) stays a
  // literal backslash per CommonMark.
  const escaped: string[] = []
  result = result.replace(/\\([!-/:-@[-`{-~])/g, (_, ch) => {
    escaped.push(ch)
    return `\x00ESC${escaped.length - 1}\x00`
  })

  // Escape HTML (after escape sequences are safely stashed)
  result = escapeHtml(result)

  // Extract inline code spans first — content inside backticks is literal
  // Double backticks first (allows literal backticks inside), then single.
  // Backslashes are literal inside code spans (CommonMark), so escape
  // placeholders that landed inside backticks are restored as \X verbatim
  // (entity-escaped, since the stashed char came from the raw text).
  const restoreEscapesInCode = (code: string): string =>
    // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
    code.replace(/\x00ESC(\d+)\x00/g, (_, i) => '\\' + escapeHtml(escaped[parseInt(i)]))
  // codeSources keeps each span's original markdown (backticks included) so a
  // span that landed inside a CriticMarkup comment can be put back verbatim —
  // comments are plain text, not markdown.
  const codeSpans: string[] = []
  const codeSources: string[] = []
  result = result.replace(/``(.+?)``/g, (match, code) => {
    // Strip one leading and one trailing space per GFM spec
    const trimmed = code.replace(/^ (.+) $/, '$1')
    codeSpans.push(`<code>${restoreEscapesInCode(trimmed)}</code>`)
    codeSources.push(restoreEscapesInCode(match))
    return `\x00CODE${codeSpans.length - 1}\x00`
  })
  result = result.replace(/`([^`]+)`/g, (match, code) => {
    codeSpans.push(`<code>${restoreEscapesInCode(code)}</code>`)
    codeSources.push(restoreEscapesInCode(match))
    return `\x00CODE${codeSpans.length - 1}\x00`
  })

  // CriticMarkup comments and highlights (see src/extensions/critic-markup/).
  // Runs after the escape and code-span stashes, so \{== and `{==x==}` stay
  // literal, and before emphasis/links, so formatting still applies inside the
  // highlighted text. Matched against the entity-escaped text (>> is &gt;&gt;).
  // The comment body is stashed so emphasis/link regexes can't rewrite it; it
  // is already entity-escaped, so it can go straight into an attribute.
  // Highlighted text may not contain ==} — otherwise the lazy match would run
  // from one lone highlight into a later highlight+comment pair.
  const comments: string[] = []
  const stashComment = (body: string): string => {
    // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel
    comments.push(body.replace(/\x00CODE(\d+)\x00/g, (_, i) => codeSources[parseInt(i)]))
    return `\x00CMT${comments.length - 1}\x00`
  }
  result = result.replace(/\{==((?:(?!==\}).)+?)==\}\{&gt;&gt;(.*?)&lt;&lt;\}/g,
    (_, text, body) => `<mark class="critic-comment" data-comment="${stashComment(body)}">${text}</mark>`)
  result = result.replace(/\{==((?:(?!==\}).)+?)==\}/g, '<mark class="critic-highlight">$1</mark>')
  result = result.replace(/\{&gt;&gt;(.*?)&lt;&lt;\}/g,
    (_, body) => `<span class="critic-comment-marker" data-critic-comment="${stashComment(body)}">💬</span>`)

  // HTML entities (&amp; &copy; &#169; &#xA9;) — see src/extensions/html-entity.ts.
  // Runs after the escape, code-span and comment stashes, so \&amp;, code and
  // comment bodies stay literal. Matched against the entity-escaped text, where
  // the source's & is &amp; — so the match itself is the attribute value.
  // Stashed, so a decoded * or _ can't open emphasis (&#42;x&#42; is literal
  // *x* in CommonMark). Unknown names such as &foo; are left as text.
  const entities: { html: string; source: string }[] = []
  result = result.replace(new RegExp('&amp;' + ENTITY_PATTERN.source.slice(1), 'g'), (match, ref) => {
    const decoded = decodeEntity(`&${ref};`)
    if (decoded === null) return match
    entities.push({ html: `<span data-entity="${match}">${escapeHtml(decoded)}</span>`, source: match })
    return `\x00ENT${entities.length - 1}\x00`
  })

  // Bold (must come before italic). Underscore delimiters require a non-word
  // character on the outside — GFM forbids intraword _ emphasis (snake_case,
  // dunder__names stay literal) but allows intraword * emphasis. Unicode
  // classes so accented/CJK words count as words too.
  result = result.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  result = result.replace(/(?<![\p{L}\p{N}_])__(.+?)__(?![\p{L}\p{N}_])/gu, '<strong>$1</strong>')

  // Italic
  result = result.replace(/\*(.+?)\*/g, '<em>$1</em>')
  result = result.replace(/(?<![\p{L}\p{N}_])_(.+?)_(?![\p{L}\p{N}_])/gu, '<em>$1</em>')

  // Strikethrough
  result = result.replace(/~~(.+?)~~/g, '<s>$1</s>')

  // Images (must come before links so ![alt](url) isn't matched as a link).
  // A destination may be wrapped in <...> (CommonMark), which is how paths
  // with spaces are written -- and how Turndown exports them. The brackets
  // are syntax, not part of the URL; `<` and `>` are already entity-escaped here.
  result = result.replace(/!\[([^\]]*)\]\((?:&lt;(.*?)&gt;|([^)]+))\)/g,
    (_, alt, angled, bare) => `<img src="${angled ?? bare}" alt="${alt}">`)

  // Links
  result = result.replace(/\[([^\]]+)\]\((?:&lt;(.*?)&gt;|([^)]+))\)/g,
    (_, text, angled, bare) => `<a href="${angled ?? bare}">${text}</a>`)

  // Entities that landed in an attribute (link href, image src/alt) keep their
  // source spelling: an attribute can't hold the entity mark, and decoding
  // there would rewrite the URL on the next save.
  result = result.replace(/="([^"]*)"/g, (attr) =>
    // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
    attr.replace(/\x00ENT(\d+)\x00/g, (_, i) => entities[parseInt(i)].source))

  // Restore inline code spans
  // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
  result = result.replace(/\x00CODE(\d+)\x00/g, (_, i) => codeSpans[parseInt(i)])

  // Restore CriticMarkup comment bodies (after code spans, so a CODE
  // placeholder inside a body was already swapped for its source above)
  // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
  result = result.replace(/\x00CMT(\d+)\x00/g, (_, i) => comments[parseInt(i)])

  // Restore HTML entities
  // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
  result = result.replace(/\x00ENT(\d+)\x00/g, (_, i) => entities[parseInt(i)].html)

  // Restore backslash-escaped characters as their literal form, entity-escaped
  // because they were stashed from the raw text (\& → &amp;, \< → &lt;)
  // eslint-disable-next-line no-control-regex -- NUL is the deliberate placeholder sentinel; it cannot appear in input (stripped on normalize)
  result = result.replace(/\x00ESC(\d+)\x00/g, (_, i) => escapeHtml(escaped[parseInt(i)]))

  return result
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}
