import type { NextFunction, Request, Response } from 'express'

import { addStockAlert, listStockAlerts, removeStockAlert } from '../services/stock-alerts.service'
import { stockAlertSchema } from '../validation/customer.validation'

async function listStockAlertsHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await listStockAlerts(request.auth!.userId))
  } catch (error) {
    next(error)
  }
}

async function addStockAlertHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(201).json(await addStockAlert(request.auth!.userId, stockAlertSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

async function removeStockAlertHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await removeStockAlert(request.auth!.userId, request.params.variantId as string))
  } catch (error) {
    next(error)
  }
}

export { addStockAlertHandler, listStockAlertsHandler, removeStockAlertHandler }
