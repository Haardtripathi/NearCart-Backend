import type { OrderHelpDraft, Prisma } from '@prisma/client'
import { z } from 'zod'

import env from '../config/env'
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import { openOrderCase } from './order-help.service'
import { callForOrder, loadCustomerOrderTarget, type OrderTarget } from './inventory-order-proxy.service'
import { assertOwnPhotos } from './photo-items.service'
import { getDraftPhotoPreviews, reserveDraftPhotos } from './issue-photo-uploads.service'

const schemas = {
  SELECT_ITEMS: z.array(z.object({ id: z.string().min(1), quantity: z.number().int().min(1).max(999) })).min(1).max(100),
  CONFIRM_BAG_COUNT: z.object({ received: z.number().int().min(0).max(99), seal: z.enum(['INTACT', 'OPEN', 'DAMAGED', 'UNKNOWN']) }).nullable(),
  ADD_DESCRIPTION: z.string().trim().max(500),
  ADD_EVIDENCE: z.array(z.string().url().max(500)).max(5),
}

type AnswerPrompt = keyof typeof schemas
type PromptId = AnswerPrompt | 'REVIEW_CASE'
type Entry = { requestId: string; promptId: AnswerPrompt; answer: Prisma.InputJsonValue | null; answeredAt: string }
type LiveHelp = {
  topics: Array<{ kind: string; title: string; question: string; pickItems: boolean; textRequired: boolean }>
  items: Array<{ id: string; name: string; quantity: number }>
}
const transcript = (draft: OrderHelpDraft) => draft.answers as unknown as Entry[]
const stale = () => createHttpError(409, 'This report draft has changed. Reopen it and try again.', { code: 'HELP_DRAFT_STALE' })

const liveHelp = (order: OrderTarget) => callForOrder<LiveHelp>(order, 'help')

export async function expireInactiveHelpDrafts(now = new Date()) {
  const eligible = {
    activeKind: { not: null },
    submissionStartedAt: null,
    submittedCaseId: null,
    updatedAt: { lte: new Date(now.getTime() - env.helpDraftRetentionDays * 86_400_000) },
  }
  const rows = await prisma.orderHelpDraft.findMany({
    where: eligible,
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take: 100,
  })
  if (!rows.length) return 0
  const removed = await prisma.orderHelpDraft.deleteMany({
    where: { ...eligible, id: { in: rows.map(({ id }) => id) } },
  })
  return removed.count
}

async function draftView(draft: OrderHelpDraft, help: LiveHelp) {
  const topic = help.topics.find(({ kind }) => kind === draft.kind)
  const prompts = {
    SELECT_ITEMS: { title: 'Which items were affected, and how many?', answerType: 'ITEMS', allowedOptions: help.items, required: true },
    CONFIRM_BAG_COUNT: { title: 'How many bags arrived, and were they sealed?', answerType: 'BAGS', required: false },
    ADD_DESCRIPTION: { title: topic?.question ?? 'What happened?', answerType: 'TEXT', required: topic?.textRequired ?? false },
    ADD_EVIDENCE: { title: 'Add photos if they show what happened', answerType: 'PHOTOS', required: false },
    REVIEW_CASE: { title: 'Review and send your report', answerType: 'REVIEW', required: true },
  }
  const promptId = draft.promptId as PromptId
  const history = transcript(draft)
  const photos = schemas.ADD_EVIDENCE.parse([...history].reverse().find((entry) => entry.promptId === 'ADD_EVIDENCE')?.answer ?? [])
  return {
    id: draft.id, kind: draft.kind, treeVersion: draft.treeVersion, orderStatus: draft.orderStatus,
    caseRevision: draft.revision, available: Boolean(topic), submittedCaseId: draft.submittedCaseId,
    submissionPending: draft.submissionStartedAt !== null && !draft.submittedCaseId,
    submissionToSupport: draft.submissionToSupport,
    transcript: history,
    photoPreviews: draft.submittedCaseId ? [] : await getDraftPhotoPreviews(draft.id, draft.orderId, draft.userId, photos),
    prompt: draft.submittedCaseId ? null : { promptId, ...prompts[promptId], caseRevision: draft.revision },
  }
}

async function ownedDraft(orderId: string, userId: string, draftId: string) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  const draft = await prisma.orderHelpDraft.findFirst({ where: { id: draftId, orderId, userId } })
  if (!draft) throw createHttpError(404, 'Report draft not found')
  return { order, draft }
}

export async function startHelpDraft(orderId: string, userId: string, kind: string) {
  const order = await loadCustomerOrderTarget(orderId, userId)
  const help = await liveHelp(order)
  const topic = help.topics.find((entry) => entry.kind === kind)
  if (!topic) throw createHttpError(409, 'This issue is no longer available for this order', { code: 'HELP_TOPIC_UNAVAILABLE' })
  const draft = await prisma.orderHelpDraft.upsert({
    where: { orderId_userId_activeKind: { orderId, userId, activeKind: kind } },
    create: { orderId, userId, kind, activeKind: kind, orderStatus: order.status, promptId: topic.pickItems ? 'SELECT_ITEMS' : 'ADD_DESCRIPTION', answers: [] },
    update: {},
  })
  return draftView(draft, help)
}

export async function listHelpDrafts(orderId: string, userId: string) {
  await loadCustomerOrderTarget(orderId, userId)
  return prisma.orderHelpDraft.findMany({
    where: { orderId, userId, activeKind: { not: null } },
    select: { id: true, kind: true, promptId: true, revision: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
  })
}

export async function discardHelpDraft(orderId: string, userId: string, draftId: string, expectedCaseRevision: number) {
  const { draft } = await ownedDraft(orderId, userId, draftId)
  const result = await prisma.orderHelpDraft.deleteMany({
    where: { id: draft.id, revision: expectedCaseRevision, submissionStartedAt: null },
  })
  if (!result.count) throw stale()
}

export async function getHelpDraft(orderId: string, userId: string, draftId: string) {
  const { order, draft } = await ownedDraft(orderId, userId, draftId)
  const help = await liveHelp(order)
  if (draft.submissionStartedAt && !draft.submittedCaseId) {
    const { receipt } = await callForOrder<{ receipt: { caseId?: string } | null }>(
      order, `help/photo-receipts/${encodeURIComponent(draft.id)}`,
    )
    if (receipt?.caseId) {
      const confirmed = await prisma.orderHelpDraft.update({
        where: { id: draft.id },
        data: { submittedCaseId: receipt.caseId, activeKind: null },
      })
      return draftView(confirmed, help)
    }
  }
  if (draft.orderStatus !== order.status && !draft.submissionStartedAt) {
    await prisma.orderHelpDraft.updateMany({
      where: { id: draft.id, revision: draft.revision, submissionStartedAt: null },
      data: { orderStatus: order.status, revision: { increment: 1 } },
    })
    return draftView(await prisma.orderHelpDraft.findUniqueOrThrow({ where: { id: draft.id } }), help)
  }
  return draftView(draft, help)
}

export async function answerHelpDraft(orderId: string, userId: string, draftId: string, entry: {
  requestId: string; promptId: AnswerPrompt; answer: unknown; expectedCaseRevision: number
}) {
  const { order, draft } = await ownedDraft(orderId, userId, draftId)
  const help = await liveHelp(order)
  const answer = schemas[entry.promptId].parse(entry.answer)
  const history = transcript(draft)
  const replay = history.find(({ requestId }) => requestId === entry.requestId)
  if (replay) {
    if (replay.promptId !== entry.promptId || JSON.stringify(replay.answer) !== JSON.stringify(answer)) {
      throw createHttpError(409, 'This answer request already recorded a different answer', { code: 'HELP_ANSWER_ID_REUSED' })
    }
    return draftView(draft, help)
  }
  const revising = draft.promptId === 'REVIEW_CASE' && history.some(({ promptId }) => promptId === entry.promptId)
  if (draft.revision !== entry.expectedCaseRevision || (!revising && draft.promptId !== entry.promptId) || draft.submissionStartedAt || draft.orderStatus !== order.status) throw stale()
  if (history.length >= 100) throw createHttpError(409, 'This draft has reached the edit limit. Start a new draft to make changes.')
  const topic = help.topics.find(({ kind }) => kind === draft.kind)
  if (!topic) throw createHttpError(409, 'This issue is no longer available for this order', { code: 'HELP_TOPIC_UNAVAILABLE' })
  let next: PromptId
  let scopedPhotos: string[] | undefined
  switch (entry.promptId) {
    case 'SELECT_ITEMS': {
      const items = schemas.SELECT_ITEMS.parse(answer)
      if (new Set(items.map(({ id }) => id)).size !== items.length ||
        items.some(({ id, quantity }) => (help.items.find((item) => item.id === id)?.quantity ?? 0) < quantity)) {
        throw createHttpError(400, 'Pick available items and quantities for this order', { code: 'HELP_ITEMS_CHANGED' })
      }
      next = draft.kind === 'MISSING_ITEMS' ? 'CONFIRM_BAG_COUNT' : 'ADD_DESCRIPTION'
      break
    }
    case 'CONFIRM_BAG_COUNT': next = 'ADD_DESCRIPTION'; break
    case 'ADD_DESCRIPTION':
      if (topic.textRequired && !answer) throw createHttpError(400, 'Tell us what happened before continuing')
      next = 'ADD_EVIDENCE'
      break
    case 'ADD_EVIDENCE':
      scopedPhotos = assertOwnPhotos(userId, schemas.ADD_EVIDENCE.parse(answer), orderId)
      next = 'REVIEW_CASE'
      break
  }
  await prisma.$transaction(async (tx) => {
    const updated = await tx.orderHelpDraft.updateMany({
      where: { id: draft.id, revision: draft.revision, submissionStartedAt: null },
      data: {
        revision: { increment: 1 }, promptId: revising ? 'REVIEW_CASE' : next,
        answers: [...history, { requestId: entry.requestId, promptId: entry.promptId, answer, answeredAt: new Date().toISOString() }],
      },
    })
    if (!updated.count) throw stale()
    if (scopedPhotos) await reserveDraftPhotos(tx, orderId, userId, draft.id, scopedPhotos)
  })
  return draftView(await prisma.orderHelpDraft.findUniqueOrThrow({ where: { id: draft.id } }), help)
}

export async function submitHelpDraft(orderId: string, userId: string, draftId: string, expectedCaseRevision: number, requestSupport = false) {
  const { order, draft } = await ownedDraft(orderId, userId, draftId)
  if (draft.submittedCaseId) return { caseId: draft.submittedCaseId }
  const supportRequested = draft.submissionStartedAt ? draft.submissionToSupport : requestSupport
  if ((!supportRequested && draft.promptId !== 'REVIEW_CASE') || draft.revision !== expectedCaseRevision) throw stale()
  if (!draft.submissionStartedAt) {
    if (draft.orderStatus !== order.status) throw stale()
    const help = await liveHelp(order)
    if (!help.topics.some(({ kind }) => kind === draft.kind)) throw createHttpError(409, 'This issue is no longer available for this order', { code: 'HELP_TOPIC_UNAVAILABLE' })
    const locked = await prisma.orderHelpDraft.updateMany({
      where: { id: draft.id, revision: draft.revision, submissionStartedAt: null },
      data: { submissionStartedAt: new Date(), submissionToSupport: supportRequested },
    })
    if (!locked.count) throw stale()
  }
  const value = (prompt: AnswerPrompt) => [...transcript(draft)].reverse().find(({ promptId }) => promptId === prompt)?.answer
  const selectedItems = value('SELECT_ITEMS')
  const body = {
    clientRequestId: draft.id, kind: draft.kind,
    items: selectedItems ? schemas.SELECT_ITEMS.parse(selectedItems) : [],
    text: schemas.ADD_DESCRIPTION.parse(value('ADD_DESCRIPTION') ?? ''),
    bagDetails: schemas.CONFIRM_BAG_COUNT.parse(value('CONFIRM_BAG_COUNT') ?? null) ?? undefined,
    photos: schemas.ADD_EVIDENCE.parse(value('ADD_EVIDENCE') ?? []),
    supportRequested,
  }
  const result = await openOrderCase(orderId, userId, body)
  await prisma.orderHelpDraft.update({ where: { id: draft.id }, data: { submittedCaseId: result.item.id, activeKind: null } })
  return { caseId: result.item.id }
}
