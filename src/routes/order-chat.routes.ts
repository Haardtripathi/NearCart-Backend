import { Router } from 'express'
import { z } from 'zod'

import { requireAuth, requireRole } from '../middleware/auth'
import { listOrderChats, markOrderChatRead, readOrderChat, reportOrderChatMessage, sendOrderChatMessage } from '../services/order-chat.service'

const seq = z.coerce.number().int().min(0)
const pageSchema = z.object({ after: seq.optional(), before: seq.optional() })
const readSchema = z.object({ seq })
const reportSchema = z.object({ reason: z.string().trim().min(1).max(500) })
const messageSchema = z.object({
  clientMessageId: z.string().trim().min(8).max(64),
  text: z.string().trim().min(1, 'Write a message first').max(500, 'A message can have up to 500 characters'),
})

const router = Router()
const customer = [requireAuth, requireRole('CUSTOMER')]

router.get('/orders/:orderId/chats', ...customer, async (request, response) => {
  response.json(await listOrderChats(request.params.orderId as string, request.auth!.userId))
})
router.get('/orders/:orderId/chats/:room/messages', ...customer, async (request, response) => {
  response.json(
    await readOrderChat(request.params.orderId as string, request.auth!.userId, request.params.room as string, pageSchema.parse(request.query)),
  )
})
router.post('/orders/:orderId/chats/:room/messages', ...customer, async (request, response) => {
  response
    .status(201)
    .json(await sendOrderChatMessage(request.params.orderId as string, request.auth!.userId, request.params.room as string, messageSchema.parse(request.body)))
})
router.post('/orders/:orderId/chats/:room/read', ...customer, async (request, response) => {
  response.json(
    await markOrderChatRead(request.params.orderId as string, request.auth!.userId, request.params.room as string, readSchema.parse(request.body)),
  )
})
router.post('/orders/:orderId/chats/:room/messages/:messageId/report', ...customer, async (request, response) => {
  const { orderId, room, messageId } = request.params
  response.status(201).json(await reportOrderChatMessage(
    orderId as string, request.auth!.userId, room as string, messageId as string, reportSchema.parse(request.body),
  ))
})

export default router
