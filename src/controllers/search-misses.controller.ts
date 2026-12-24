import type { NextFunction, Request, Response } from 'express'

import { recordSearchMiss } from '../services/search-misses.service'
import { searchMissSchema } from '../validation/customer.validation'

async function recordSearchMissHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(201).json(await recordSearchMiss(request.auth!.userId, searchMissSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

export { recordSearchMissHandler }
