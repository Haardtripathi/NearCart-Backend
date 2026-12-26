/** Reading a shopping list: "1. aata 5kg", "2 pkt maggi", "अमूल दूध 500 ml x 2", "half kg sugar". */

/** Weight in grams, volume in millilitres, or pieces (a dozen eggs). */
interface Amount {
  kind: 'g' | 'ml' | 'pc'
  value: number
}

interface ListLine {
  text: string
  name: string
  count: number
  amount: Amount | null
  /** "6 eggs", not "6 packets": may be the number of pieces inside one box. */
  bareCount: boolean
}

const LIST_MAX_LINES = 30

const UNITS: Array<[RegExp, Amount['kind'], number]> = [
  [/^(kgs?|kilos?|kilograms?|किलो|कि\.?ग्रा\.?|કિલો|કિગ્રા)$/, 'g', 1000],
  [/^(g|gm|gms|gr|grams?|ग्राम|ગ્રામ)$/, 'g', 1],
  [/^(l|lt|ltr|ltrs|lit|lits|litres?|liters?|लीटर|લીટર|લિટર)$/, 'ml', 1000],
  [/^(ml|mls)$/, 'ml', 1],
]
const UNIT = '(?:kgs?|kilos?|kilograms?|gms?|gr|grams?|g|ltrs?|lits?|lt|litres?|liters?|mls?|l|किलो|ग्राम|लीटर|કિલો|કિગ્રા|ગ્રામ|લીટર|લિટર)'
const NUMBER = '(?:\\d+(?:\\.\\d+)?)'
const END = '(?![\\p{L}\\p{M}\\p{N}])'
const START = '(?<![\\p{L}\\p{M}\\p{N}.])'
const PACKS = '(?:packets?|pkts?|pks?|packs?|pouch(?:es)?|pcs?|pieces?|nos?|bottles?|boxe?s?|box|jars?|tins?|bars?|bunch(?:es)?|bags?|पैकेट|પેકેટ|નંગ)'

const plain = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    // Hindi and Gujarati digits.
    .replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966))
    .replace(/[૦-૯]/g, (digit) => String(digit.charCodeAt(0) - 0x0ae6))
    .replace(/(\d),(\d)/g, '$1.$2')
    // NFKC writes ½ as 1⁄2; people type 1/2.
    .replace(/(?:(\d+)\s+)?(\d)\s*[⁄/]\s*(\d)(?!\d)/g, (_all, whole: string | undefined, top: string, bottom: string) =>
      Number(bottom) > 0 ? String(Number(whole ?? 0) + Number(top) / Number(bottom)) : ' ',
    )
    .replace(new RegExp(`${START}(half|aadha|adha|adho|आधा|અડધો)\\s*(?=${UNIT}${END})`, 'gu'), '0.5 ')
    .replace(new RegExp(`${START}(quarter|pav|pa|पाव|પા)\\s*(?=(?:kgs?|kilos?|किलो|કિલો)${END})`, 'gu'), '0.25 ')

const toAmount = (number: string, unit: string): Amount | null => {
  const found = UNITS.find(([pattern]) => pattern.test(unit))
  const value = found ? Number(number) * found[2] : 0
  return found && value > 0 ? { kind: found[1], value } : null
}

/** The size of a pack: "500 g", "1 L", "4 x 100 g". Null when the name says no weight. */
function packAmount(name: string | null | undefined): Amount | null {
  const text = plain(name ?? '')
  const match = text.match(new RegExp(`(?:(\\d+)\\s*[x×*]\\s*)?${START}(${NUMBER})\\s*(${UNIT})${END}`, 'u'))
  const amount = match ? toAmount(match[2]!, match[3]!) : null
  if (amount) return match![1] ? { ...amount, value: amount.value * Number(match![1]) } : amount
  const pieces = text.match(new RegExp(`${START}(\\d{1,3})\\s*(?:pcs?|pieces?|nos?|eggs?|नंग|નંગ)${END}`, 'u'))
  return pieces && Number(pieces[1]) > 0 ? { kind: 'pc', value: Number(pieces[1]) } : null
}

const wholeCount = (value: string | undefined) => Math.min(99, Math.max(1, Math.round(Number(value) || 1)))

function readLine(raw: string): ListLine | null {
  const text = raw
    .replace(/[\u0000-\u001f\u200b-\u200f\u2028-\u202e]/g, ' ')
    // Bullets, tick boxes and "1." or "2)" in front.
    .replace(/^[\s\-–—•*·▪●○☐☑✓✔]+/u, '')
    .replace(/^\d{1,2}[.)]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  let name = ` ${plain(text)} `
  let amount: Amount | null = null
  let count: number | null = null
  let bareCount = false
  const take = (pattern: string, use: (match: RegExpMatchArray) => void) => {
    const match = name.match(new RegExp(pattern, 'u'))
    if (!match) return
    use(match)
    name = name.replace(match[0], ' ')
  }

  // "₹20", "rs 20": what it may cost is not a number of packs.
  take(`(?:₹|${START}rs\\.?)\\s*${NUMBER}(?:\\s*/-)?`, () => undefined)
  take(`${START}(${NUMBER})\\s*(${UNIT})${END}`, (match) => (amount = toAmount(match[1]!, match[2]!)))
  take(`${START}(${NUMBER})?\\s*(?:dozens?|dozen|darjan|दर्जन|ડઝન)${END}`, (match) => (amount ??= { kind: 'pc', value: Math.max(1, Math.round(12 * Number(match[1] ?? 1))) }))
  if (count === null) take(`(?:${START}[x×*]\\s*(\\d{1,2})|${START}(\\d{1,2})\\s*[x×*])${END}`, (match) => (count = wholeCount(match[1] ?? match[2])))
  if (count === null) take(`${START}(\\d{1,2})\\s*${PACKS}${END}`, (match) => (count = wholeCount(match[1])))
  if (count === null) {
    take(`(?:^\\s*(\\d{1,2})\\s+(?=\\p{L})|[\\s\\-:=]+(\\d{1,2})\\s*$)`, (match) => {
      count = wholeCount(match[1] ?? match[2])
      bareCount = amount === null
    })
  }

  name = name
    .replace(new RegExp(`${START}${PACKS}${END}`, 'gu'), ' ')
    .replace(/[^\p{L}\p{M}\p{N}&'%.+ -]/gu, ' ')
    .replace(/(^|\s)[.\-+&']+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return /\p{L}/u.test(name) ? { text, name: name.slice(0, 60), count: count ?? 1, amount, bareCount } : null
}

/** One item per line; commas and semicolons separate items too, "1,5 kg" doesn't. The same thing is asked for once. */
function readShoppingList(text: string): { lines: ListLine[]; leftOut: number } {
  const lines = text
    .split(/[\n;]|,(?!\d)|(?<!\d),/)
    .map(readLine)
    .filter((line): line is ListLine => line !== null)
  const unique = [...new Map(lines.map((line) => [`${line.name}|${line.amount?.kind}${line.amount?.value}`, line])).values()]
  return { lines: unique.slice(0, LIST_MAX_LINES), leftOut: Math.max(0, unique.length - LIST_MAX_LINES) }
}

interface SizeOption {
  id: string
  amount: Amount | null
  available: number
}

/**
 * Which size to put in the cart and how many: 1 kg of a thing sold in 500 g packs is two packs.
 * Prefers the biggest size that adds up exactly, then the closest one. `exact` is false when the
 * customer gets something other than what the list says.
 */
function chooseSize(line: Pick<ListLine, 'count' | 'amount' | 'bareCount'>, sizes: SizeOption[], defaultId: string): { id: string; quantity: number; exact: boolean } | null {
  const inStock = sizes.filter((size) => size.available >= 1)
  if (inStock.length === 0) return null
  const cut = (size: SizeOption, quantity: number, exact: boolean) => {
    const allowed = Math.min(99, Math.floor(size.available), quantity)
    return { id: size.id, quantity: allowed, exact: exact && allowed === quantity }
  }
  const usual = inStock.find((size) => size.id === defaultId) ?? inStock[0]!
  let { amount, count } = line
  if (!amount && line.bareCount && usual.amount?.kind === 'pc' && usual.amount.value > 1) {
    amount = { kind: 'pc', value: count }
    count = 1
  }
  if (!amount) return cut(usual, count, true)

  const weighed = inStock.filter((size) => size.amount?.kind === amount.kind)
  if (weighed.length === 0) return cut(usual, count, false)
  const exact = weighed
    .map((size) => ({ size, times: amount.value / size.amount!.value }))
    .filter(({ size, times }) => Number.isInteger(times) && times <= 12 && size.available >= times * count)
    .sort((a, b) => a.times - b.times)[0]
  if (exact) return cut(exact.size, exact.times * count, true)
  const closest = weighed.reduce((best, size) => (distance(size.amount!.value, amount.value) < distance(best.amount!.value, amount.value) ? size : best))
  return cut(closest, Math.max(1, Math.round(amount.value / closest.amount!.value)) * count, false)
}

/** How many times bigger or smaller, so 500 g is nearer to 400 g than to 1 kg. */
const distance = (a: number, b: number) => Math.abs(Math.log(a / b))

export { LIST_MAX_LINES, chooseSize, packAmount, readLine, readShoppingList }
export type { Amount, ListLine, SizeOption }
