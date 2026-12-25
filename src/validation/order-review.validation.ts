import { z } from 'zod'

const stars = z.number().int().min(1, 'Rating must be at least 1').max(5, 'Rating cannot exceed 5')

const createOrderReviewSchema = z.object({
  rating: stars,
  driverRating: stars.nullish(),
  avoidDriver: z.boolean().optional(),
  comment: z.string().trim().max(2000, 'Comment is too long').optional().or(z.literal('')),
})

const shopReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(10),
})

const avoidDriverSchema = z.object({ avoid: z.boolean() })

const shopReviewsScopeSchema = z.object({
  organizationId: z.string().trim().min(1),
  /** Separated by commas; left out means every branch. */
  branchIds: z
    .string()
    .transform((ids) => ids.split(',').filter(Boolean))
    .optional(),
})

const internalShopReviewsSchema = shopReviewsScopeSchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  toAnswer: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
})

/** An empty text takes the answer back. */
const shopReviewReplySchema = shopReviewsScopeSchema.extend({ text: z.string().trim().max(500) })

const reviewReportSchema = z.object({ reason: z.enum(['RUDE', 'PRIVATE', 'NOT_TRUE', 'OTHER']) })
const shopReviewReportSchema = shopReviewsScopeSchema.extend(reviewReportSchema.shape)
const reviewDecisionSchema = z.object({ decision: z.enum(['KEEP', 'REMOVE_WORDS', 'REMOVE_ANSWER']) })

type ReviewReportReason = z.infer<typeof reviewReportSchema>['reason']
type ReviewDecision = z.infer<typeof reviewDecisionSchema>['decision']
type CreateOrderReviewInput = z.infer<typeof createOrderReviewSchema>
type ShopReviewsQueryInput = z.infer<typeof shopReviewsQuerySchema>

type ShopReviewsScope = z.infer<typeof shopReviewsScopeSchema>

export { avoidDriverSchema, createOrderReviewSchema, internalShopReviewsSchema, reviewDecisionSchema, reviewReportSchema, shopReviewReplySchema, shopReviewReportSchema, shopReviewsQuerySchema }
export type { CreateOrderReviewInput, ReviewDecision, ReviewReportReason, ShopReviewsQueryInput, ShopReviewsScope }
