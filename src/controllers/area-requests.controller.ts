import type { NextFunction, Request, Response } from 'express'

import { getAreaRequest, removeAreaRequest, saveAreaRequest } from '../services/area-requests.service'
import { areaRequestSchema } from '../validation/customer.validation'

async function getAreaRequestHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await getAreaRequest(request.auth!.userId))
  } catch (error) {
    next(error)
  }
}

async function saveAreaRequestHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await saveAreaRequest(request.auth!.userId, areaRequestSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

async function removeAreaRequestHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await removeAreaRequest(request.auth!.userId))
  } catch (error) {
    next(error)
  }
}

export { getAreaRequestHandler, removeAreaRequestHandler, saveAreaRequestHandler }
