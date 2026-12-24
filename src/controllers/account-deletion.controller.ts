import type { NextFunction, Request, Response } from 'express'

import { deleteCustomerAccount } from '../services/account-deletion.service'
import { deleteAccountSchema } from '../validation/customer.validation'

async function deleteCustomerAccountHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.status(200).json(await deleteCustomerAccount(request.auth!.userId, deleteAccountSchema.parse(request.body).password))
  } catch (error) {
    next(error)
  }
}

export { deleteCustomerAccountHandler }
