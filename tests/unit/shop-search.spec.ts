import { describe, expect, it } from 'vitest'

import { filterShopsBySearch, parseShopSearch } from '../../src/utils/shop-search'

const shop = (name: string, category: string, area = 'Shivranjani') => ({ name, category, area, city: 'Ahmedabad' })
const shops = [
  shop('Radhe Dairy', 'Dairy'),
  shop('Haldiram’s Sweets', 'Sweets & Namkeen'),
  shop('D-Mart', 'Grocery', 'Makarba'),
  shop('Silk House', 'Clothing'),
  shop('Apollo', 'Pharmacy'),
]
const find = (text: string) => filterShopsBySearch(shops, parseShopSearch(text)).map(({ name }) => name)

describe('shop search', () => {
  it('matches name, category, area and city, needing every word', () => {
    expect(find('radhe')).toEqual(['Radhe Dairy'])
    expect(find('pharmacy')).toEqual(['Apollo'])
    expect(find('makarba')).toEqual(['D-Mart'])
    expect(find('DAIRY  shivranjani ahmedabad')).toEqual(['Radhe Dairy'])
    expect(find('dairy makarba')).toEqual([])
  })

  it('understands filler words, plurals and missing punctuation', () => {
    expect(find('grocery store near me')).toEqual(['D-Mart'])
    expect(find('groceries')).toEqual(['D-Mart'])
    expect(find('dmart')).toEqual(['D-Mart'])
    expect(find('haldirams')).toEqual(['Haldiram’s Sweets'])
  })

  it('forgives a small slip, but only when nothing matches as typed', () => {
    expect(find('pharmcay')).toEqual(['Apollo'])
    expect(find('shivrnjani dairi')).toEqual(['Radhe Dairy'])
    // One letter from "Silk", but a different word.
    expect(find('milk')).toEqual([])
    expect(find('xyz')).toEqual([])
  })

  it('finds nothing, rather than everything, for punctuation alone', () => {
    expect(find('%')).toEqual([])
    expect(find('!!')).toEqual([])
  })
})
