import type { NextFunction, Request, Response } from 'express'

import { isListPhotoOn, readListPhoto } from '../services/list-photo.service'
import { matchShoppingList } from '../services/shopping-list.service'
import { createHttpError } from '../utils/httpError'
import { LIST_MAX_LINES, readShoppingList } from '../utils/shoppingList'
import { shoppingListSchema } from '../validation/customer.validation'

/** Whether the app may offer the camera. */
function getShoppingListHandler(_request: Request, response: Response): void {
  response.json({ photo: isListPhotoOn(), maxLines: LIST_MAX_LINES })
}

async function matchShoppingListHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    response.json(await matchShoppingList(shoppingListSchema.parse(request.body)))
  } catch (error) {
    next(error)
  }
}

async function readShoppingListPhotoHandler(request: Request, response: Response, next: NextFunction): Promise<void> {
  try {
    if (!request.file) throw createHttpError(400, 'Image file is required')
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(request.file.mimetype)) throw createHttpError(400, 'Please choose a photo (JPG, PNG or WebP).')
    const { lines } = readShoppingList(await readListPhoto(request.file))
    if (lines.length === 0) throw createHttpError(422, "Couldn't find a list in this photo. Take it closer and in good light, or type your list.")
    response.json({ lines: lines.map((line) => line.text) })
  } catch (error) {
    next(error)
  }
}

export { getShoppingListHandler, matchShoppingListHandler, readShoppingListPhotoHandler }
