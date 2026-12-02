export function crossPaperCredit(source) {
  if (!source) return null
  const origin = source.kind === 'kagi'
    ? `Kagi News${source.category ? ` · ${source.category}` : ''}`
    : source.feed
  return `${source.title} — ${origin} · via CrossPaper`
}
