import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'

import {
  listLinkedShopsTodayStatus,
  updateLinkedShopsSchedule,
  updateLinkedShopsTodayStatus,
} from '../services/internal-shop-status.service'
import { closeShopsOfOrganization, saveInternalShopListing } from '../services/internal-shop-listing.service'
import {
  applyInventoryOrderEvent,
  INVENTORY_ORDER_EVENT_TYPES,
} from '../services/orders.service'
import { kvDel, kvSetNx } from '../lib/kvStore'
import { notifyCustomerOfChatMessage } from '../services/order-chat.service'
import { notifyCustomerOfCaseUpdate } from '../services/order-help.service'
import { answerReview, listReviewsForShop } from '../services/order-review.service'
import { listWaitingAreas } from '../services/area-requests.service'
import { decideReportedReview, listReportedReviews, reportReviewAsShop } from '../services/review-reports.service'
import { listShopDemand } from '../services/search-misses.service'
import { closedShopsSchema, internalShopListingSchema } from '../validation/internal.validation'
import { internalShopReviewsSchema, reviewDecisionSchema, shopReviewReplySchema, shopReviewReportSchema } from '../validation/order-review.validation'
import { updateShopScheduleSchema, updateShopTodayStatusSchema } from '../validation/shop-owner.validation'

const orderEventSchema = z.object({
  externalOrderId: z.string().trim().min(1),
  status: z.string().trim().min(1),
  // Deliberately a plain string, not `z.enum(...)`: an event type this deployment doesn't know
  // about (the sibling NearCart-Inventory repo shipping a new one first — exactly what happened
  // when partial fulfilment added PARTIAL_PROPOSED/ACCEPTED/DECLINED/EXPIRED) used to fail
  // validation and come back as a 400, which reads on the Inventory side as "the webhook is
  // broken". Unknown types are now dropped quietly with a 200 by the handler below, so a
  // rollout in either order is safe.
  eventType: z.string().trim().min(1),
  assignedDriver: z
    .object({
      fullName: z.string(),
      phone: z.string(),
      vehicleType: z.string(),
    })
    .nullable()
    .optional(),
  // Delivery-proof photo (Cloudinary URL), sent by NearCart-Inventory on a DELIVERED event.
  // Optional/nullable so payloads from before that sibling repo ships its side of this — or a
  // DELIVERED event where the driver simply didn't capture a photo — still validate cleanly.
  deliveryProofPhotoUrl: z.string().trim().min(1).nullable().optional(),
  deliveryProofPhotoUrls: z.array(z.string().trim().min(1)).max(10).nullable().optional(),
  deliveredAt: z.string().datetime({ offset: true }).optional(),
  // DRIVER_ACCEPTED: when the driver accepted (ISO). REJECTED: the reason the shop gave.
  driverAcceptedAt: z.string().trim().min(1).nullable().optional(),
  rejectionReason: z.string().trim().max(1000).nullable().optional(),
  // DELIVERY_FAILED: the driver's reason as a code (CUSTOMER_UNREACHABLE…).
  failureCode: z.string().trim().max(60).optional(),
  // The shop's partial-fulfilment proposal, sent on every PARTIAL_* event. Passed through
  // unvalidated on purpose — this is a trusted, shared-secret-authenticated service-to-service
  // call, and the one consumer (`applyInventoryOrderEvent`, for the push body) treats every
  // field defensively.
  partialFulfilment: z.unknown().optional(),
  // ITEMS_TAKEN_OFF: everything missing so far, and the names of what went this time.
  takenOff: z.unknown().optional(),
  takenOffNow: z.array(z.string()).optional(),
  // The shop's photo item prices, on PHOTO_ITEMS_PRICED. Same trusted channel as above.
  photoItems: z.unknown().optional(),
  // DRIVER_AT_DOOR and DRIVER_DELAYED: what the driver reported.
  road: z
    .object({ driverName: z.string(), amountToCollect: z.number().optional(), minutes: z.number().optional(), reason: z.string().optional() })
    .nullable()
    .optional(),
  // CHAT_MESSAGE: which chat, and who wrote (null = the shop).
  chat: z.object({ room: z.string(), senderName: z.string().nullable() }).nullable().optional(),
  // CASE_UPDATE: the customer's report that was answered.
  orderCase: z.object({ id: z.string(), fromShop: z.boolean() }).nullable().optional(),
  // One id per event, identical on every retry of it (NearCart-Inventory retries a timed-out or
  // failed delivery up to 3 times). Optional: older Inventory builds don't send it.
  eventId: z.string().trim().min(1).max(100).optional(),
})

/** How long a processed eventId is remembered. Inventory's retries span seconds; a day is ample. */
const ORDER_EVENT_DEDUPE_TTL_SECONDS = 24 * 60 * 60

/**
 * Claims an event id so a retried delivery of the same event is acknowledged without being
 * applied again — above all without pushing the customer twice (an attempt that timed out on the
 * sender's side may well have been processed here). Fails open: a KV outage must not drop real
 * events, so it then behaves as before (process every delivery).
 */
async function claimOrderEvent(eventId: string | undefined): Promise<'claimed' | 'duplicate' | 'unclaimed'> {
  if (!eventId) {
    return 'unclaimed'
  }

  try {
    return (await kvSetNx(`order-event:${eventId}`, '1', ORDER_EVENT_DEDUPE_TTL_SECONDS)) ? 'claimed' : 'duplicate'
  } catch (error) {
    console.warn('[NearKart] Order-event dedupe store unavailable — processing without it:', error)
    return 'unclaimed'
  }
}

const KNOWN_ORDER_EVENT_TYPES = new Set<string>(INVENTORY_ORDER_EVENT_TYPES)

async function receiveInventoryOrderEventHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = orderEventSchema.parse(request.body)

    const isChatMessage = payload.eventType === 'CHAT_MESSAGE'
    const isCaseUpdate = payload.eventType === 'CASE_UPDATE'
    if (!isChatMessage && !isCaseUpdate && !KNOWN_ORDER_EVENT_TYPES.has(payload.eventType)) {
      // Acknowledge and drop. A non-2xx here would only make the sender retry and log warnings
      // for an event we legitimately have nothing to do with.
      console.warn(
        `[NearKart] Ignoring unknown inventory order event type "${payload.eventType}" for order ${payload.externalOrderId}.`,
      )
      response.status(200).json({ received: true, ignored: true })
      return
    }

    const claim = await claimOrderEvent(payload.eventId)

    if (claim === 'duplicate') {
      response.status(200).json({ received: true, duplicate: true })
      return
    }

    try {
      // Messages change nothing about the order, and also come after it was delivered.
      if (isChatMessage) await notifyCustomerOfChatMessage(payload.externalOrderId, payload.chat)
      else if (isCaseUpdate) await notifyCustomerOfCaseUpdate(payload.externalOrderId, payload.orderCase)
      else await applyInventoryOrderEvent(payload as Parameters<typeof applyInventoryOrderEvent>[0])
    } catch (error) {
      // Not applied — release the claim so the sender's retry is processed instead of dropped.
      if (claim === 'claimed') {
        await kvDel(`order-event:${payload.eventId}`).catch(() => undefined)
      }

      throw error
    }

    response.status(200).json({ received: true })
  } catch (error) {
    next(error)
  }
}

// Shop "open today" confirmation, proxied by NearCart-Inventory on behalf of the Partner app —
// see `internal-shop-status.service.ts`. The shop is addressed by the Inventory org/branch it's
// linked to (`Shop.inventoryOrganizationId` / `inventoryBranchId`), never by NearCart shop id.
const shopTodayStatusScopeSchema = z.object({
  organizationId: z.string().trim().min(1),
  branchId: z.string().trim().min(1).optional(),
})

// Same `isOpen` / `reason` rules as the shop owner's own endpoint — extended, not re-declared.
const internalUpdateShopTodayStatusSchema = updateShopTodayStatusSchema.extend(
  shopTodayStatusScopeSchema.shape,
)

async function listShopsTodayStatusHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const scope = shopTodayStatusScopeSchema.parse(request.query)
    const result = await listLinkedShopsTodayStatus(scope)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function updateShopsTodayStatusHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = internalUpdateShopTodayStatusSchema.parse(request.body)
    const result = await updateLinkedShopsTodayStatus(payload)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

const internalUpdateShopScheduleSchema = updateShopScheduleSchema.extend(shopTodayStatusScopeSchema.shape)

async function updateShopsScheduleHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await updateLinkedShopsSchedule(internalUpdateShopScheduleSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

async function saveShopListingHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    response.status(200).json(await saveInternalShopListing(internalShopListingSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

const shopDemandScopeSchema = z.object({
  organizationId: z.string().trim().min(1),
  /** Separated by commas; left out means every branch. */
  branchIds: z
    .string()
    .transform((ids) => ids.split(',').filter(Boolean))
    .optional(),
})

/** What customers near this organization's shops look for and wait for. */
async function listShopDemandHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json({ item: await listShopDemand(shopDemandScopeSchema.parse(request.query)) })
  } catch (error) {
    next(error)
  }
}

async function closeShopsHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId, state } = closedShopsSchema.parse(request.body)
    await closeShopsOfOrganization(organizationId, state)
    response.status(200).json({ ok: true })
  } catch (error) {
    next(error)
  }
}

async function listReviewsForShopHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await listReviewsForShop(internalShopReviewsSchema.parse(request.query)))
  } catch (error) {
    next(error)
  }
}

async function answerReviewHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const { text, ...scope } = shopReviewReplySchema.parse(request.body)
    response.status(200).json({ item: await answerReview(request.params.reviewId as string, scope, text) })
  } catch (error) {
    next(error)
  }
}

async function reportReviewAsShopHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const { reason, ...scope } = shopReviewReportSchema.parse(request.body)
    await reportReviewAsShop(request.params.reviewId as string, scope, reason)
    response.status(200).json({ ok: true })
  } catch (error) {
    next(error)
  }
}

async function listWaitingAreasHandler(_request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await listWaitingAreas())
  } catch (error) {
    next(error)
  }
}

async function listReportedReviewsHandler(_request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json({ items: await listReportedReviews() })
  } catch (error) {
    next(error)
  }
}

async function decideReportedReviewHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    await decideReportedReview(request.params.reviewId as string, reviewDecisionSchema.parse(request.body).decision)
    response.status(200).json({ ok: true })
  } catch (error) {
    next(error)
  }
}

export {
  answerReviewHandler,
  closeShopsHandler,
  decideReportedReviewHandler,
  listReportedReviewsHandler,
  listReviewsForShopHandler,
  listShopDemandHandler,
  listShopsTodayStatusHandler,
  listWaitingAreasHandler,
  receiveInventoryOrderEventHandler,
  reportReviewAsShopHandler,
  saveShopListingHandler,
  updateShopsScheduleHandler,
  updateShopsTodayStatusHandler,
}
