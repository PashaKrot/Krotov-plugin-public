import { redactSecrets } from '../safety/redact.js'
import { markdownToTelegramHtml } from './html.js'
import { htmlToPlainText, joinPieces, mapPosition, mask, maskWithEdits, render, slice, visibleToHtml,
  type SourceFormat, type VisibleText } from './telegram-visible.js'

export type OutboundText = { text: string; parseMode?: SourceFormat }

function sameVisible(a: VisibleText, b: VisibleText): boolean {
  return a.text === b.text && JSON.stringify(a.entities) === JSON.stringify(b.entities)
}

export function protectOutbound(source: OutboundText, secrets?: readonly string[]): OutboundText {
  const visible = render(source.text, source.parseMode)
  const safe = mask(visible, secrets)
  if (!source.parseMode || visible.literalFallback) return { text: safe.text }
  if (sameVisible(visible, safe) && redactSecrets(source.text, secrets) === source.text) return source
  return { text: visibleToHtml(safe), parseMode: 'HTML' }
}

export function richNeedsProtectedFallback(markdown: string, secrets?: readonly string[]): boolean {
  const visible = render(markdownToTelegramHtml(markdown), 'HTML')
  if (!sameVisible(visible, mask(visible, secrets))) return true

  // Telegram Rich can interpret punctuation escapes, inline styles in link
  // labels, and nested markup that our legacy Markdown formatter leaves literal.
  const approximate = htmlToPlainText(markdown).replace(/\\([!-~])/g, '$1').replace(/[*_~`]+/g, '')
  if (approximate === markdown) return false
  const projected = render(markdownToTelegramHtml(approximate), 'HTML')
  return !sameVisible(projected, mask(projected, secrets))
}

/** Recheck a reply as one text before reusing its saved part indexes. */
export function protectOutboundParts(parts: readonly OutboundText[], secrets?: readonly string[],
  patternRulesAcrossParts = true): OutboundText[] {
  const original = parts.map(part => render(part.text, part.parseMode))
  const whole = joinPieces(original)
  const { visible, passes } = maskWithEdits(whole, secrets, patternRulesAcrossParts)
  let end = 0
  return parts.map((part, index) => {
    const piece = original[index]!
    const start = end
    end += piece.text.length
    const masked = slice(visible, mapPosition(start, passes), mapPosition(end, passes))
    if (sameVisible(piece, masked)) return protectOutbound(part, secrets)
    if (!part.parseMode || piece.literalFallback) return protectOutbound({ text: masked.text }, secrets)
    return protectOutbound({ text: visibleToHtml(masked), parseMode: 'HTML' }, secrets)
  })
}
