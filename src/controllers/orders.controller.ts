import type { NextFunction, Request, Response } from 'express'
import { z } from 'zod'

import { buildMeta } from '../utils/response'
import { getTimestamp } from '../utils/time'
import {
  cancelOrder,
  createOrder,
  getOrderById,
  getCheckoutRequest,
  respondToPartialFulfilment,
  respondToPhotoItems,
} from '../services/orders.service'
import { updateOrderDeliveryDetails } from '../services/delivery-details.service'
import { createOrderReview, setAvoidDriver } from '../services/order-review.service'
import { reportReviewAsCustomer } from '../services/review-reports.service'
import { addOrderItems, cancelAddItems, startAddItems } from '../services/order-add-items.service'
import {
  addItemsSchema,
  checkoutPayloadSchema,
  deliveryDetailsSchema,
  photoItemsResponseSchema,
  partialFulfilmentResponseSchema,
} from '../validation/orders.validation'
import { avoidDriverSchema, createOrderReviewSchema, reviewReportSchema } from '../validation/order-review.validation'

async function createOrderHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = checkoutPayloadSchema.parse(request.body)
    const order = await createOrder(payload, {
      customerUserId: request.auth!.userId,
    })

    response.status(order.inventorySyncStatus === 'FAILED' || order.inventorySyncStatus === 'PENDING' ? 202 : 201).json({
      item: order,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function getCheckoutRequestHandler(request: Request, response: Response) {
  const params = z.object({
    shopId: z.string().trim().min(1).max(100),
    checkoutRequestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
  }).parse(request.params)
  const item = await getCheckoutRequest(request.auth!.userId, params.shopId, params.checkoutRequestId)
  response.set('Cache-Control', 'private, no-store').json({ item })
}

async function getOrderByIdHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const order = await getOrderById(request.params.orderId as string, {
      userId: request.auth!.userId,
      role: request.auth!.role,
      shopOwnerProfileId: request.auth!.user.shopOwnerProfile?.id ?? null,
    })

    response.status(200).json({
      item: order,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function cancelOrderHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const order = await cancelOrder(request.params.orderId as string, {
      userId: request.auth!.userId,
      role: request.auth!.role,
      shopOwnerProfileId: request.auth!.user.shopOwnerProfile?.id ?? null,
    })

    response.status(200).json({
      item: order,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function setAvoidDriverHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    const { avoid } = avoidDriverSchema.parse(request.body)
    await setAvoidDriver(request.params.orderId as string, request.auth!.userId, avoid)
    response.status(200).json({ item: { avoidDriver: avoid } })
  } catch (error) {
    next(error)
  }
}

async function createOrderReviewHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = createOrderReviewSchema.parse(request.body)
    const review = await createOrderReview(payload, {
      orderId: request.params.orderId as string,
      customerUserId: request.auth!.userId,
    })

    response.status(201).json({
      item: review,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function reportReviewHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    await reportReviewAsCustomer(request.params.reviewId as string, request.auth!.userId, reviewReportSchema.parse(request.body).reason)
    response.status(200).json({ ok: true })
  } catch (error) {
    next(error)
  }
}

async function respondToPartialFulfilmentHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = partialFulfilmentResponseSchema.parse(request.body)
    const order = await respondToPartialFulfilment(
      request.params.orderId as string,
      {
        userId: request.auth!.userId,
        role: request.auth!.role,
        shopOwnerProfileId: request.auth!.user.shopOwnerProfile?.id ?? null,
      },
      payload,
    )

    response.status(200).json({
      item: order,
      meta: {
        source: 'database',
        timestamp: getTimestamp(),
      },
    })
  } catch (error) {
    next(error)
  }
}

async function respondToPhotoItemsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const input = photoItemsResponseSchema.parse(request.body)
    const order = await respondToPhotoItems(
      request.params.orderId as string,
      { userId: request.auth!.userId, role: request.auth!.role },
      input,
    )

    response.status(200).json({ item: order, meta: buildMeta() })
  } catch (error) {
    next(error)
  }
}

const customerOf = (request: Request) => ({ userId: request.auth!.userId, role: request.auth!.role })

async function startAddItemsHandler(request: Request, response: Response) {
  const item = await startAddItems(request.params.orderId as string, customerOf(request))
  response.status(200).json({ item, meta: buildMeta() })
}

async function cancelAddItemsHandler(request: Request, response: Response) {
  const item = await cancelAddItems(request.params.orderId as string, customerOf(request))
  response.status(200).json({ item, meta: buildMeta() })
}

async function addItemsHandler(request: Request, response: Response) {
  const input = addItemsSchema.parse(request.body)
  const item = await addOrderItems(request.params.orderId as string, customerOf(request), input)
  response.status(200).json({ item, meta: buildMeta() })
}

async function updateDeliveryDetailsHandler(request: Request, response: Response) {
  const input = deliveryDetailsSchema.parse(request.body)
  const orderId = request.params.orderId as string
  await updateOrderDeliveryDetails(orderId, request.auth!.userId, input)
  const item = await getOrderById(orderId, { userId: request.auth!.userId, role: request.auth!.role })
  response.status(200).json({ item, meta: buildMeta() })
}

export {
  addItemsHandler,
  cancelAddItemsHandler,
  startAddItemsHandler,
  updateDeliveryDetailsHandler,
  cancelOrderHandler,
  createOrderHandler,
  createOrderReviewHandler,
  reportReviewHandler,
  setAvoidDriverHandler,
  getOrderByIdHandler,
  getCheckoutRequestHandler,
  respondToPartialFulfilmentHandler,
  respondToPhotoItemsHandler,
}
