/** Shopping lists the way people write them. */
import { describe, expect, it } from 'vitest'

import { chooseSize, packAmount, readLine, readShoppingList } from '../../src/utils/shoppingList'

describe('one line of a shopping list', () => {
  it.each<[string, string, number, string | null]>([
    ['1. Aata 5kg', 'aata', 1, 'g5000'],
    ['2 pkt maggi', 'maggi', 2, null],
    ['Amul doodh 500 ml x 2', 'amul doodh', 2, 'ml500'],
    ['half kg sugar', 'sugar', 1, 'g500'],
    ['1/2 kg tamatar', 'tamatar', 1, 'g500'],
    ['1 1/2 kg onion', 'onion', 1, 'g1500'],
    ['½ kg bhindi', 'bhindi', 1, 'g500'],
    ['1,5 kg potato', 'potato', 1, 'g1500'],
    ['pav kilo mirchi', 'mirchi', 1, 'g250'],
    ['pav 2 packet', 'pav', 2, null],
    ['चीनी २ किलो', 'चीनी', 1, 'g2000'],
    ['ખાંડ ૧ કિલો', 'ખાંડ', 1, 'g1000'],
    ['- bread', 'bread', 1, null],
    ['☐ eggs 1 dozen', 'eggs', 1, 'pc12'],
    ['Parle-G - 4', 'parle-g', 4, null],
    ['dhaniya ₹20', 'dhaniya', 1, null],
    ['3 dettol soap', 'dettol soap', 3, null],
    ['oil 1 ltr', 'oil', 1, 'ml1000'],
    ['Surf Excel (1 kg)', 'surf excel', 1, 'g1000'],
    ['200 g paneer x 3', 'paneer', 3, 'g200'],
  ])('%s', (text, name, count, amount) => {
    const line = readLine(text)!
    expect([line.name, line.count, line.amount ? `${line.amount.kind}${line.amount.value}` : null]).toEqual([name, count, amount])
  })

  it('is nothing when there is no word in it', () => {
    for (const text of ['', '  ', '12345', '---', '5 kg', '₹200']) expect(readLine(text), text).toBeNull()
  })
})

describe('a whole list', () => {
  it('splits lines and commas, asks for the same thing once and stops at 30', () => {
    expect(readShoppingList('milk,2 bread; eggs\n\nMilk\n1,5 kg onion').lines.map((line) => line.name)).toEqual(['milk', 'bread', 'eggs', 'onion'])
    const long = readShoppingList(Array.from({ length: 35 }, (_, index) => `item ${String.fromCharCode(97 + (index % 26))}${index > 25 ? 'x' : ''}`).join('\n'))
    expect([long.lines.length, long.leftOut]).toEqual([30, 5])
  })

  it('stays quick on nonsense', () => {
    const start = Date.now()
    readShoppingList(`${'1 '.repeat(1500)}`)
    readShoppingList(`${'x1/'.repeat(1000)}`)
    expect(Date.now() - start).toBeLessThan(200)
  })
})

describe('the size that goes in the cart', () => {
  const sizes = (...names: string[]) => names.map((name) => ({ id: name, amount: packAmount(name), available: 20 }))
  const pick = (text: string, options: ReturnType<typeof sizes>, usual = options[0]!.id) => chooseSize(readLine(text)!, options, usual)

  it('takes the biggest size that adds up', () => {
    expect(pick('sugar 1 kg', sizes('500 g', '1 kg', '5 kg'))).toEqual({ id: '1 kg', quantity: 1, exact: true })
    expect(pick('tomato 1.5 kg', sizes('250 g', '500 g', '1 kg'))).toEqual({ id: '500 g', quantity: 3, exact: true })
    expect(pick('sugar 1 kg x 2', sizes('500 g'))).toEqual({ id: '500 g', quantity: 4, exact: true })
    expect(pick('noodles 280 g', sizes('4 x 70 g'))).toEqual({ id: '4 x 70 g', quantity: 1, exact: true })
  })

  it('knows a dozen from a box', () => {
    expect(pick('1 dozen eggs', sizes('6 pcs', '12 pcs'))).toEqual({ id: '12 pcs', quantity: 1, exact: true })
    expect(pick('eggs 2 dozen', sizes('6 pcs'))).toEqual({ id: '6 pcs', quantity: 4, exact: true })
    expect(pick('6 eggs', sizes('6 pcs'))).toEqual({ id: '6 pcs', quantity: 1, exact: true })
    expect(pick('2 eggs', sizes('6 pcs'))).toEqual({ id: '6 pcs', quantity: 1, exact: false })
    expect(pick('2 packet eggs', sizes('6 pcs'))).toEqual({ id: '6 pcs', quantity: 2, exact: true })
    expect(pick('1 dozen banana', sizes('1 kg'))).toEqual({ id: '1 kg', quantity: 1, exact: false })
  })

  it('takes the closest one and says so when nothing adds up', () => {
    expect(pick('ghee 1 L', sizes('200 ml', '900 ml'))).toEqual({ id: '200 ml', quantity: 5, exact: true })
    expect(pick('oil 1 L', sizes('910 ml', '5 L'))).toEqual({ id: '910 ml', quantity: 1, exact: false })
    expect(pick('oil 1 kg', sizes('1 L'))).toEqual({ id: '1 L', quantity: 1, exact: false })
  })

  it('takes the usual size without an amount, never more than there is', () => {
    expect(pick('3 bread', sizes('400 g', '800 g'), '800 g')).toEqual({ id: '800 g', quantity: 3, exact: true })
    expect(chooseSize(readLine('3 bread')!, [{ id: 'a', amount: null, available: 2 }], 'a')).toEqual({ id: 'a', quantity: 2, exact: false })
    expect(chooseSize(readLine('bread')!, [{ id: 'a', amount: null, available: 0 }], 'a')).toBeNull()
  })
})
