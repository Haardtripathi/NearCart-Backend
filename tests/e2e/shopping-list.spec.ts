/** A shopping list, typed or photographed: which nearby shop has most of it, and what goes in the cart. */
import request from 'supertest'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/services/inventory-client.service', async () => {
  const { createInventoryClientMock } = await import('../helpers/inventory-mock-factory')
  return createInventoryClientMock()
})

import app from '../../src/app'
import env from '../../src/config/env'
import prisma from '../../src/lib/prisma'
import { searchInventoryShops } from '../../src/services/inventory-client.service'
import { createApprovedShop, registerVerifiedCustomer, type CustomerFixture, type ShopFixture } from '../helpers/fixtures'

const HOME = { latitude: 26.4499, longitude: 80.3319 } // Kanpur, this file only
const AT = { lat: HOME.latitude, lng: HOME.longitude }
let customer: CustomerFixture
let big: ShopFixture
let small: ShopFixture

const product = (name: string, sizes: Record<string, number>, relevance = 5, available = 20) => {
  const variants = Object.entries(sizes).map(([size, price], index) => ({
    id: `${name}-${size}`, sku: size, barcode: null, name: size, imageUrl: null, price, mrp: null, unitLabel: null, isDefault: index === 0,
    stock: { availableQty: available, stockStatus: 'IN_STOCK', isAvailable: true },
  }))
  return {
    id: name, slug: name, name, description: null, imageUrl: null, price: variants[0]!.price, mrp: null, stockStatus: 'IN_STOCK', availableQty: available,
    isAvailable: true, category: null, brand: null, unitLabel: null, hasVariants: true, variantCount: variants.length, primaryVariantId: variants[0]!.id, relevance, variants,
  }
}

beforeAll(async () => {
  customer = await registerVerifiedCustomer()
  big = await createApprovedShop({ ...HOME, serviceRadiusKm: 10 })
  small = await createApprovedShop({ ...HOME, latitude: HOME.latitude + 0.009, serviceRadiusKm: 10 })
  const branchOf = async (shop: ShopFixture) => (await prisma.shop.findUniqueOrThrow({ where: { id: shop.shopId } })).inventoryBranchId!
  const [bigBranch, smallBranch] = [await branchOf(big), await branchOf(small)]
  const stock: Record<string, Record<string, ReturnType<typeof product>[]>> = {
    [bigBranch]: {
      milk: [product('Milk Rusk', { '500 g': 40 }, 5), product('Toned Milk', { '500 ml': 28, '1 L': 55 }, 5)],
      sugar: [product('Sugar', { '1 kg': 45, '5 kg': 220 })],
      bread: [product('Bread', { '400 g': 40 })],
    },
    [smallBranch]: { milk: [product('Cow Milk', { '500 ml': 30 })] },
  }
  vi.mocked(searchInventoryShops).mockImplementation((async (input: { shops: Array<{ organizationId: string; branchId: string }>; search: string }) => ({
    correctedSearch: null,
    shops: input.shops.map((shop) => {
      const items = stock[shop.branchId]?.[input.search] ?? []
      return { ...shop, items, totalItems: items.length }
    }),
  })) as never)
})
afterEach(() => { env.listPhotoToken = ''; vi.mocked(fetch).mockRestore?.() })

const match = (body: object, token = customer.accessToken) => request(app).post('/api/customer/shopping-list/match').set('Authorization', `Bearer ${token}`).send(body)
const photo = () => request(app).post('/api/customer/shopping-list/photo').set('Authorization', `Bearer ${customer.accessToken}`).attach('file', Buffer.from('photo'), { filename: 'list.jpg', contentType: 'image/jpeg' })
type Shop = { shop: { id: string }; found: number; total: number; lines: Array<{ line: number; options: Array<{ product: { name: string }; pick: object }> }> }

describe('matching a list', () => {
  it('puts the shop with most of the list first and picks sizes that add up', async () => {
    const { status, body } = await match({ ...AT, text: '1. Milk 1 ltr\n2 bread\nsugar 2kg\nsaffron' })
    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.lines.map((line: { name: string }) => line.name)).toEqual(['milk', 'bread', 'sugar', 'saffron'])
    const shops = body.shops as Shop[]
    expect(shops.map((entry) => [entry.shop.id, entry.found])).toEqual([[big.shopId, 3], [small.shopId, 1]])
    // The milk sold by the litre goes before the equally good rusk; 55 + 2 × 40 + 2 × 45.
    expect(shops[0]!.lines[0]!.options.map((option) => option.product.name)).toEqual(['Toned Milk', 'Milk Rusk'])
    expect(shops[0]!.lines[0]!.options[0]!.pick).toEqual({ variantId: 'Toned Milk-1 L', quantity: 1, exact: true, total: 55 })
    expect(shops[0]!.total).toBe(225)
    expect(shops[1]!.lines[0]!.options[0]!.pick).toMatchObject({ variantId: 'Cow Milk-500 ml', quantity: 2 })
  })

  it('can ask one shop only', async () => {
    const { body } = await match({ ...AT, text: 'milk\nbread', shopId: small.shopId })
    expect((body.shops as Shop[]).map((entry) => [entry.shop.id, entry.found])).toEqual([[small.shopId, 1]])
  })

  it('needs a customer, a place and a list', async () => {
    expect((await request(app).post('/api/customer/shopping-list/match').send({ ...AT, text: 'milk' })).status).toBe(401)
    expect((await match({ text: 'milk' })).status).toBe(400)
    expect((await match({ ...AT, text: '  ' })).status).toBe(400)
    expect((await match({ ...AT, text: '12345' })).body).toMatchObject({ lines: [], shops: [] })
  })
})

describe('a photo of a list', () => {
  const answer = (status: number, body: object) => vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))

  it('is off without a key', async () => {
    const options = await request(app).get('/api/customer/shopping-list').set('Authorization', `Bearer ${customer.accessToken}`)
    expect(options.body).toEqual({ photo: false, maxLines: 30 })
    expect((await photo()).status).toBe(503)
  })

  it('gives back the lines for the customer to check', async () => {
    env.listPhotoToken = 'secret-key'
    const asked = answer(201, { status: 'succeeded', output: ['doodh 1 ltr\n', '- tuver dal 1kg\n2 maggi'] })
    const { status, body } = await photo()
    expect(status, JSON.stringify(body)).toBe(200)
    expect(body.lines).toEqual(['doodh 1 ltr', 'tuver dal 1kg', '2 maggi'])
    const [url, init] = asked.mock.calls[0]!
    expect(String(url)).toBe('https://api.replicate.com/v1/models/openai/gpt-4.1-mini/predictions')
    expect(JSON.parse(String(init!.body)).input.image_input).toEqual([`data:image/jpeg;base64,${Buffer.from('photo').toString('base64')}`])
  })

  it('says plainly when there is no list, or the reader is down', async () => {
    env.listPhotoToken = 'secret-key'
    answer(201, { status: 'succeeded', output: 'NONE' })
    expect((await photo()).status).toBe(422)
    for (const [status, body] of [[500, {}], [402, { detail: 'secret billing text' }], [201, { status: 'processing', output: null }]] as const) {
      answer(status, body)
      const failed = await photo()
      expect(failed.status).toBe(503)
      expect(failed.body.message).toBe("Couldn't read the photo now. Try again, or type your list.")
    }
  })
})
