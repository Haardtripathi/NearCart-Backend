import type { NextFunction, Request, Response } from 'express'

import {
  decideShopDetails,
  listOrders,
  listInventoryOrganizations,
  listPendingShopApprovals,
  listShops,
  listUsers,
  updateShopApproval,
  updateShopStorefront,
} from '../services/admin.service'
import {
  updateShopApprovalSchema,
  updateShopStorefrontSchema,
} from '../validation/admin.validation'
import { paginationQuerySchema } from '../validation/pagination.validation'

async function listUsersHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pagination = paginationQuerySchema.parse(request.query)
    const result = await listUsers(pagination)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function listPendingShopApprovalsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pagination = paginationQuerySchema.parse(request.query)
    const result = await listPendingShopApprovals(pagination)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function updateShopApprovalHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = updateShopApprovalSchema.parse(request.body)
    const result = await updateShopApproval(
      request.params.shopId as string,
      payload.approvalStatus,
    )

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function decideShopDetailsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { approvalStatus } = updateShopApprovalSchema.parse(request.body)
    response.status(200).json(await decideShopDetails(request.params.shopId as string, approvalStatus))
  } catch (error) {
    next(error)
  }
}

async function listShopsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pagination = paginationQuerySchema.parse(request.query)
    const result = await listShops(pagination)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function listInventoryOrganizationsHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await listInventoryOrganizations(
      typeof request.query.search === 'string' ? request.query.search : null,
    )

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function updateShopStorefrontHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = updateShopStorefrontSchema.parse(request.body)
    const result = await updateShopStorefront(
      request.params.shopId as string,
      payload,
    )

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

async function listOrdersHandler(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const pagination = paginationQuerySchema.parse(request.query)
    const result = await listOrders(pagination)

    response.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export {
  decideShopDetailsHandler,
  listOrdersHandler,
  listInventoryOrganizationsHandler,
  listPendingShopApprovalsHandler,
  listShopsHandler,
  listUsersHandler,
  updateShopApprovalHandler,
  updateShopStorefrontHandler,
}
