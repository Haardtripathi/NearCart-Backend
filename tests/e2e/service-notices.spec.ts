/** NearCart's notices at a place, and the pause on new orders they can bring. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createInventoryClientMock } from '../helpers/inventory-mock-factory'

vi.mock('../../src/services/inventory-client.service', () => createInventoryClientMock())

import request from 'supertest'

import app from '../../src/app'
import { listInventoryNotices, type InventoryNotice } from '../../src/services/inventory-client.service'
import { forgetNotices } from '../../src/services/service-notices.service'
import { createApprovedShop, registerVerifiedCustomer } from '../helpers/fixtures'

const noticesMock = vi.mocked(listInventoryNotices)
const HERE = { latitude: 23.03, longitude: 72.56 }
const notice = (extra: Partial<InventoryNotice> = {}): InventoryNotice => ({
  id: 'n1', title: 'Heavy rain', message: 'Riders wait until the roads are clear.', pausesOrders: true,
  endsAt: new Date(Date.now() + 3_600_000).toISOString(), ...HERE, radiusKm: 3, ...extra,
})
const seenAt = async (query: object) => (await request(app).get('/api/public/notices').query(query)).body.items
const again = (items: InventoryNotice[]) => { forgetNotices(); noticesMock.mockReset().mockResolvedValue(items) }

beforeEach(() => again([]))

describe('notices', () => {
  it('shows them where they count, and keeps the last known ones when they cannot be read', async () => {
    again([notice(), notice({ id: 'n2', pausesOrders: false, radiusKm: null, latitude: null, longitude: null }), notice({ id: 'n3', endsAt: new Date(Date.now() - 1000).toISOString() })])
    expect(await seenAt({ lat: 23.03, lng: 72.56 })).toEqual([
      expect.objectContaining({ id: 'n1', title: 'Heavy rain', pausesOrders: true }), expect.objectContaining({ id: 'n2' }),
    ])
    expect((await seenAt({ lat: 23.2, lng: 72.56 })).map((item: { id: string }) => item.id)).toEqual(['n2'])
    expect((await seenAt({})).map((item: { id: string }) => item.id)).toEqual(['n2'])

    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000)
    noticesMock.mockRejectedValue(new Error('down'))
    expect(await seenAt({ lat: 23.03, lng: 72.56 })).toHaveLength(2)
    later.mockRestore()
  })

  it('shows a new one to the first who looks after half a minute', async () => {
    again([])
    expect(await seenAt({ lat: 23.03, lng: 72.56 })).toEqual([])
    noticesMock.mockResolvedValue([notice()])
    expect(await seenAt({ lat: 23.03, lng: 72.56 })).toEqual([])
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000)
    expect(await seenAt({ lat: 23.03, lng: 72.56 })).toHaveLength(1)
    later.mockRestore()
  })

  it('stops new orders in the area until it ends', async () => {
    const [{ shopId }, { accessToken }] = [await createApprovedShop({ serviceRadiusKm: 50 }), await registerVerifiedCustomer()]
    const order = () => request(app).post('/api/orders').set('Authorization', `Bearer ${accessToken}`).send({
      shopId, customerName: 'Rainy Customer', customerPhone: '9998887777', deliveryAddressLine1: 'Flat 1', city: 'Ahmedabad', pincode: '380015',
      paymentMethod: 'COD', ...HERE, items: [{ productId: 'rain-a', quantity: 1 }],
    })
    again([notice()])
    const refused = await order()
    expect(refused.status).toBe(409)
    expect(refused.body.details.code).toBe('ORDERS_PAUSED')
    expect(refused.body.message).toMatch(/^Heavy rain: no new orders here until .+\. Riders wait until the roads are clear\.$/)

    again([notice({ latitude: 23.5 }), notice({ pausesOrders: false })])
    expect((await order()).status).toBe(201)
  })
})
