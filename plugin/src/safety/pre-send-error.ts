// Adapted from qwwiwi/codex-cli-telegram-plugin (Apache-2.0).
// Masking did not settle: a registered value overlaps the mask marker, so every pass changes the text again.
// Nothing was sent; the send fails closed.
export class MaskFixedPointError extends Error {
  override readonly name = 'MaskFixedPointError'
}
