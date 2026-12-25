/**
 * "Report this review", from a customer or the shop. NearCart's admin decides in the Partner app.
 * Only words can be taken away: the stars come from a real delivered order and keep counting, so a
 * shop can't use reports to get rid of a bad rating.
 */
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import { emailAdmins } from '../utils/admin-mail'
import type { ReviewDecision, ReviewReportReason, ShopReviewsScope } from '../validation/order-review.validation'
import { publicName, reviewsOfShops } from './order-review.service'

const REASON_TEXT: Record<ReviewReportReason, string> = {
  RUDE: 'Rude or hateful',
  PRIVATE: "Shows someone's private details",
  NOT_TRUE: 'Not true or an advert',
  OTHER: 'Something else',
}

const gone = () => createHttpError(404, 'This review is gone', { code: 'REVIEW_NOT_FOUND' })

async function saveReport(reviewId: string, reporterKey: string, reason: ReviewReportReason): Promise<void> {
  const review = await prisma.orderReview.findUnique({
    where: { id: reviewId },
    include: { shop: { select: { name: true } }, reports: { where: { decidedAt: null }, select: { id: true }, take: 1 } },
  })
  if (!review) throw gone()
  // Only stars: there is nothing to take away.
  if (!review.comment && !review.shopReply) return

  // Twice from the same person is still one report, also after the admin decided to keep it.
  await prisma.reviewReport.upsert({
    where: { reviewId_reporterKey: { reviewId, reporterKey } },
    create: { reviewId, reporterKey, reason },
    update: {},
  })
  if (review.reports.length === 0) {
    void emailAdmins(`A review of ${review.shop.name} was reported`, [
      `Reason: ${REASON_TEXT[reason]}`,
      ...(review.comment ? [`The review: ${review.comment}`] : []),
      ...(review.shopReply ? [`The shop's answer: ${review.shopReply}`] : []),
      'Open the Partner app as NearCart admin, then Account and "Reported reviews" to decide.',
    ]).catch((error: unknown) => console.warn(`[review] Could not email the admins about review ${reviewId}`, error))
  }
}

async function reportReviewAsCustomer(reviewId: string, customerUserId: string, reason: ReviewReportReason): Promise<void> {
  await saveReport(reviewId, `customer:${customerUserId}`, reason)
}

async function reportReviewAsShop(reviewId: string, scope: ShopReviewsScope, reason: ReviewReportReason): Promise<void> {
  const mine = await prisma.orderReview.findFirst({ where: { ...reviewsOfShops(scope), id: reviewId }, select: { id: true } })
  if (!mine) throw gone()
  await saveReport(reviewId, `shop:${scope.organizationId}`, reason)
}

/** For the admin: the reviews that still wait for an answer, the oldest report first. */
async function listReportedReviews() {
  const reports = await prisma.reviewReport.findMany({
    where: { decidedAt: null },
    orderBy: { createdAt: 'asc' },
    take: 500,
    include: {
      review: { include: { shop: { select: { name: true } }, customer: { select: { fullName: true } }, order: { select: { orderNumber: true } } } },
    },
  })
  const byReview = new Map<string, typeof reports>()
  for (const report of reports) byReview.set(report.reviewId, [...(byReview.get(report.reviewId) ?? []), report])

  return [...byReview.values()].map((all) => {
    const { review } = all[0]!
    return {
      id: review.id,
      shopName: review.shop.name,
      orderNumber: review.order.orderNumber,
      reviewerName: publicName(review.customer.fullName),
      rating: review.rating,
      comment: review.comment,
      reply: review.shopReply,
      createdAt: review.createdAt,
      reportedAt: all[0]!.createdAt,
      reports: all.map((report) => ({ from: report.reporterKey.startsWith('shop:') ? 'SHOP' : 'CUSTOMER', reason: REASON_TEXT[report.reason as ReviewReportReason] ?? report.reason })),
    }
  })
}

async function decideReportedReview(reviewId: string, decision: ReviewDecision): Promise<void> {
  const review = await prisma.orderReview.findUnique({ where: { id: reviewId } })
  if (!review) throw gone()

  await prisma.$transaction([
    prisma.reviewReport.updateMany({ where: { reviewId, decidedAt: null }, data: { decidedAt: new Date() } }),
    ...(decision === 'REMOVE_WORDS'
      ? [
          prisma.orderReview.update({
            where: { id: reviewId },
            // An answer to words nobody can read makes no sense any more.
            data: { comment: null, removedWords: review.comment ?? review.removedWords, shopReply: null, shopRepliedAt: null },
          }),
        ]
      : []),
    ...(decision === 'REMOVE_ANSWER' ? [prisma.orderReview.update({ where: { id: reviewId }, data: { shopReply: null, shopRepliedAt: null } })] : []),
  ])
}

export { decideReportedReview, listReportedReviews, reportReviewAsCustomer, reportReviewAsShop }
