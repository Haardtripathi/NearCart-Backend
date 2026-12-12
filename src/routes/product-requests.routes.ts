import { Router } from 'express'
import { z } from 'zod'

import { productRequestRateLimiter } from '../middleware/rateLimit'
import { inventoryRequest } from '../services/inventory-client.service'
import { getMappedPublicShop } from '../services/public-storefront.service'

const router = Router()
const bridge = '/api/internal/product-requests'
const id = z.string().trim().max(100).regex(/^[a-zA-Z0-9_-]+$/)
const payload = z.object({
  shopId: id,
  requestKey: z.string().regex(/^[a-zA-Z0-9-]{16,80}$/),
  note: z.string().trim().min(1).max(500),
  photoBase64: z.string().min(1).max(873_816),
})

router.use((_request, response, next) => {
  response.set('Cache-Control', 'private, no-store')
  next()
})

router.post('/', productRequestRateLimiter, async (request, response) => {
  const { shopId, ...draft } = payload.parse(request.body)
  const shop = await getMappedPublicShop(shopId)

  const result = await inventoryRequest<{ id: string }>(bridge, {
    method: 'POST',
    body: {
      ...draft,
      customerId: request.auth!.userId,
      shopId: shop.id,
      shopName: shop.name,
      organizationId: shop.inventoryOrganizationId,
      branchId: shop.inventoryBranchId,
    },
  })
  response.status(200).json(result)
})

router.get('/', async (request, response) => {
  const query = z.object({ before: id.optional(), shopId: id.optional() }).parse(request.query)
  const customer = encodeURIComponent(request.auth!.userId)
  response.json(await inventoryRequest(`${bridge}/customers/${customer}`, { query }))
})

router.get('/:id', async (request, response) => {
  const customer = encodeURIComponent(request.auth!.userId)
  const requestId = encodeURIComponent(id.parse(request.params.id))
  response.json(await inventoryRequest(`${bridge}/customers/${customer}/${requestId}`))
})

export default router
