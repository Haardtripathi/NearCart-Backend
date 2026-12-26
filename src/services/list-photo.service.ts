import env from '../config/env'
import { createHttpError } from '../utils/httpError'
import { LIST_MAX_LINES } from '../utils/shoppingList'

/** Reads a photo of a shopping list with a paid AI model on Replicate. Without a key it is off. */
const isListPhotoOn = () => Boolean(env.listPhotoToken)

const TIMEOUT_MS = 50_000
const PROMPT = `This is a photo of a shopping list from India, often handwritten, in English, Hindi, Gujarati or a mix.
Write every item on its own line, in the order of the list, exactly as asked for: the name, then the amount if there is one.
Use English letters for the name ("doodh", "tuver dal"). Leave out crossed-out items, prices, dates, names of people and phone numbers.
Write nothing else: no numbering, no notes. At most ${LIST_MAX_LINES} lines.
If the photo is not a shopping list or cannot be read, write only NONE.`

const unavailable = () => createHttpError(503, "Couldn't read the photo now. Try again, or type your list.")

interface Prediction {
  status?: string
  output?: unknown
}

/** The photo goes to the model and is not kept anywhere by us. */
async function readListPhoto(photo: { buffer: Buffer; mimetype: string }): Promise<string> {
  if (!isListPhotoOn()) throw createHttpError(503, 'Reading a photo is not available yet. Type your list instead.')

  const image = `data:${photo.mimetype};base64,${photo.buffer.toString('base64')}`
  let prediction: Prediction
  try {
    const response = await fetch(`https://api.replicate.com/v1/models/${env.listPhotoModel}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.listPhotoToken}`, 'Content-Type': 'application/json', Prefer: 'wait=45' },
      body: JSON.stringify({ input: { prompt: PROMPT, [env.listPhotoImageField]: [image] } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`answered ${response.status}`)
    prediction = (await response.json()) as Prediction
  } catch (error) {
    console.error('[list-photo] Reading failed:', error instanceof Error ? error.message : 'unknown')
    throw unavailable()
  }
  // Still working after 45 seconds counts as failed: nobody waits longer for a list.
  if (prediction.status === 'failed' || prediction.status === 'canceled' || prediction.output == null) {
    console.error('[list-photo] No answer, status', prediction.status)
    throw unavailable()
  }

  const text = (Array.isArray(prediction.output) ? prediction.output.join('') : String(prediction.output)).trim()
  if (!text || /^none\.?$/i.test(text)) {
    throw createHttpError(422, "Couldn't find a list in this photo. Take it closer and in good light, or type your list.")
  }
  return text.slice(0, 3000)
}

export { isListPhotoOn, readListPhoto }
