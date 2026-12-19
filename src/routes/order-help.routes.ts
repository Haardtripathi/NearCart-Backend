import { Router } from 'express'
import { z } from 'zod'

import { requireAuth, requireRole } from '../middleware/auth'
import { actOnOrderCase, getOrderHelp, openOrderCase } from '../services/order-help.service'

const text = z.string().trim().max(500, 'Please use up to 500 characters')
const openSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(64),
  kind: z.string().trim().min(1).max(40),
  items: z.array(z.object({ id: z.string().min(1), quantity: z.number().int().min(1).max(999) })).max(100).default([]),
  text: text.default(''),
  photos: z.array(z.string().url().max(500)).max(5, 'Add up to 5 photos').default([]),
})
const messageSchema = z.object({ clientId: z.string().trim().min(8).max(64), text: text.min(1, 'Write a message first') })
const askSchema = z.object({ text: text.nullish() })

const router = Router()
const customer = [requireAuth, requireRole('CUSTOMER')]

router.get('/orders/:orderId/help', ...customer, async (request, response) => {
  response.json(await getOrderHelp(request.params.orderId as string, request.auth!.userId))
})
router.post('/orders/:orderId/help/cases', ...customer, async (request, response) => {
  response.status(201).json(await openOrderCase(request.params.orderId as string, request.auth!.userId, openSchema.parse(request.body)))
})
router.post('/orders/:orderId/help/cases/:caseId/messages', ...customer, async (request, response) => {
  const { orderId, caseId } = request.params as Record<string, string>
  response.status(201).json(await actOnOrderCase(orderId!, request.auth!.userId, caseId!, 'messages', messageSchema.parse(request.body)))
})
router.post('/orders/:orderId/help/cases/:caseId/accept', ...customer, async (request, response) => {
  const { orderId, caseId } = request.params as Record<string, string>
  response.json(await actOnOrderCase(orderId!, request.auth!.userId, caseId!, 'accept'))
})
router.post('/orders/:orderId/help/cases/:caseId/ask-nearcart', ...customer, async (request, response) => {
  const { orderId, caseId } = request.params as Record<string, string>
  response.json(await actOnOrderCase(orderId!, request.auth!.userId, caseId!, 'ask-nearcart', askSchema.parse(request.body ?? {})))
})

export default router
