import { t } from './i18n.js'

// Emoji for Hardcover's mood tags (shared by the book page and Stats). Hardcover
// files pace ("fast-paced") under moods too; those are split out as pace.
const EMOJI = {
  adventurous: '🗺️',
  challenging: '🧗',
  dark: '🌑',
  emotional: '🥹',
  funny: '😂',
  hopeful: '🌅',
  informative: '💡',
  inspiring: '✨',
  lighthearted: '🎈',
  mysterious: '🔍',
  reflective: '🪞',
  relaxing: '🛋️',
  sad: '😢',
  tense: '😬',
  romantic: '💕',
  cozy: '☕',
  scary: '👻',
  'fast-paced': '⚡',
  'medium-paced': '🚶',
  'slow-paced': '🐢',
}

// The word in the app's language. Tags are free text: unknown ones stay as they are.
function label(key, name) {
  const text = t(`${key}.${name.toLowerCase()}`, { defaultValue: name })
  if (text.toLowerCase() === name.toLowerCase()) return name
  return /^\p{Lu}/u.test(name) ? text[0].toUpperCase() + text.slice(1) : text
}
export const moodLabel = (mood) => label('moods', mood)
export const genreLabel = (genre) => label('book.genre', genre)

export const moodEmoji = (mood) => EMOJI[mood.toLowerCase()] ?? '📖'
export const isPace = (mood) => /-paced$/i.test(mood)
