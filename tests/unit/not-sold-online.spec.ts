import { describe, expect, it } from 'vitest'

import { checkoutPayloadSchema } from '../../src/validation/orders.validation'

const order = (note?: string) =>
  checkoutPayloadSchema.safeParse({
    shopId: 's1', customerName: 'A', customerPhone: '9999999999', deliveryAddressLine1: '1 Street', city: 'Surat', pincode: '395001',
    paymentMethod: 'COD', items: [], photoItems: [{ note, quantity: 1, photos: ['https://res.cloudinary.com/x/a.jpg'] }],
  })

describe('tobacco, alcohol and prescription medicines asked for with a photo', () => {
  it('is refused with a sentence the customer understands', () => {
    for (const note of ['Marlboro 1 packet', 'cold BEER', 'બીડી', 'शराब', 'Azithromycin 500']) {
      const result = order(note)
      expect(result.error?.issues[0]?.message, note).toBe("Shops can't send tobacco, alcohol or medicines that need a prescription through NearCart. Please take it out of your photo items.")
    }
  })

  it('leaves harmless words and photos without words alone', () => {
    for (const note of [undefined, 'Beer shampoo', 'rum and raisin ice cream', 'wine glass', 'Ginger, 100 g', 'root beer']) {
      expect(order(note).error?.issues ?? [], note).toEqual([])
    }
  })
})
