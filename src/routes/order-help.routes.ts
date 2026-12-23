import { Router } from 'express'
import { z } from 'zod'

import { requireAuth, requireRole } from '../middleware/auth'
import { orderPhotoRateLimiter } from '../middleware/rateLimit'
import { uploadOrderPhotoHandler } from '../modules/uploads/uploads.controller'
import { parseShopLogoUpload } from '../modules/uploads/uploads.routes'
import { actOnOrderCase, getOrderHelp, openOrderCase } from '../services/order-help.service'
import { answerHelpDraft, discardHelpDraft, getHelpDraft, listHelpDrafts, startHelpDraft, submitHelpDraft } from '../services/order-help-drafts.service'

const text = z.string().trim().max(500, 'Please use up to 500 characters')
const openSchema = z.object({
  clientRequestId: z.string().trim().min(8).max(64),
  kind: z.string().trim().min(1).max(40),
  items: z.array(z.object({ id: z.string().min(1), quantity: z.number().int().min(1).max(999) })).max(100).default([]),
  text: text.default(''),
  bagDetails: z.object({
    received: z.number().int().min(0).max(99),
    seal: z.enum(['INTACT', 'OPEN', 'DAMAGED', 'UNKNOWN']),
  }).optional(),
  photos: z.array(z.string().url().max(500)).max(5, 'Add up to 5 photos').default([]),
})
const messageSchema = z.object({ clientId: z.string().trim().min(8).max(64), text: text.min(1, 'Write a message first') })
const askSchema = z.object({ text: text.nullish() })
const revisionSchema = z.object({ expectedCaseRevision: z.number().int().min(0) })
const answerSchema = revisionSchema.extend({
  requestId: z.string().trim().min(8).max(64),
  promptId: z.enum(['SELECT_ITEMS', 'CONFIRM_BAG_COUNT', 'ADD_DESCRIPTION', 'ADD_EVIDENCE']),
  answer: z.unknown(),
})

const router = Router()
const customer = [requireAuth, requireRole('CUSTOMER')]

router.get('/orders/:orderId/help', ...customer, async (request, response) => {
  response.json(await getOrderHelp(request.params.orderId as string, request.auth!.userId))
})
router.get('/orders/:orderId/help/drafts', ...customer, async (request, response) => {
  response.json({ items: await listHelpDrafts(request.params.orderId as string, request.auth!.userId) })
})
router.post('/orders/:orderId/help/drafts', ...customer, async (request, response) => {
  const { kind } = z.object({ kind: z.string().trim().min(1).max(40) }).parse(request.body)
  response.status(201).json({ item: await startHelpDraft(request.params.orderId as string, request.auth!.userId, kind) })
})
router.get('/orders/:orderId/help/drafts/:draftId', ...customer, async (request, response) => {
  response.json({ item: await getHelpDraft(request.params.orderId as string, request.auth!.userId, request.params.draftId as string) })
})
router.post('/orders/:orderId/help/drafts/:draftId/answers', ...customer, async (request, response) => {
  const { orderId, draftId } = request.params as Record<string, string>
  response.json({ item: await answerHelpDraft(orderId!, request.auth!.userId, draftId!, answerSchema.parse(request.body)) })
})
router.post('/orders/:orderId/help/drafts/:draftId/submit', ...customer, async (request, response) => {
  const { orderId, draftId } = request.params as Record<string, string>
  const { expectedCaseRevision, requestSupport } = revisionSchema.extend({ requestSupport: z.boolean().optional() }).parse(request.body)
  response.status(201).json(await submitHelpDraft(orderId!, request.auth!.userId, draftId!, expectedCaseRevision, requestSupport))
})
router.delete('/orders/:orderId/help/drafts/:draftId', ...customer, async (request, response) => {
  const { orderId, draftId } = request.params as Record<string, string>
  await discardHelpDraft(orderId!, request.auth!.userId, draftId!, revisionSchema.parse(request.body).expectedCaseRevision)
  response.sendStatus(204)
})
router.post('/orders/:orderId/help/photos', ...customer, orderPhotoRateLimiter, parseShopLogoUpload, uploadOrderPhotoHandler)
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
