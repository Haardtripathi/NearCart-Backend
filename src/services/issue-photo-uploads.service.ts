import { ensureCloudinaryConfigured } from '../config/cloudinary'
import env from '../config/env'
import type { Prisma } from '@prisma/client'
import prisma from '../lib/prisma'
import { createHttpError } from '../utils/httpError'
import { callForOrder, loadCustomerOrderTarget } from './inventory-order-proxy.service'

const UPLOAD_MAX_AGE_MS = 24 * 60 * 60_000
const CLEANUP_RETRY_MS = 15 * 60_000
const RECEIPT_RETRY_MS = 60 * 60_000
const DAY_MS = 24 * 60 * 60_000
const invalidPhoto = () => createHttpError(400, 'One of the photos could not be used. Please add it again.', { code: 'INVALID_ORDER_PHOTO' })

export async function getDraftPhotoPreviews(draftId: string, orderId: string, userId: string, urls: string[]) {
  if (!urls.length) return []
  const scoped = await prisma.issuePhotoUpload.findMany({
    where: { orderId, userId, deletedAt: null, url: { in: urls }, OR: [{ draftId }, { claimedRequestId: draftId }] },
    select: { url: true, storageKey: true, storageType: true },
  })
  return urls.map((url) => {
    const photo = scoped.find((entry) => entry.url === url)
    if (photo?.storageType !== 'authenticated') return { url }
    try {
      return { url, previewUrl: ensureCloudinaryConfigured().utils.private_download_url(photo.storageKey, 'jpg', {
        resource_type: 'image', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 900,
      }) }
    } catch {
      return { url }
    }
  })
}

export async function reserveDraftPhotos(tx: Prisma.TransactionClient, orderId: string, userId: string, draftId: string, urls: string[]) {
  const scope = { orderId, userId, claimedRequestId: null, deletedAt: null, cleanupStartedAt: null }
  if (urls.length) {
    const result = await tx.issuePhotoUpload.updateMany({
      where: {
        ...scope, url: { in: urls },
        OR: [
          { draftId },
          { draftId: null, createdAt: { gt: new Date(Date.now() - UPLOAD_MAX_AGE_MS) } },
        ],
      },
      data: { draftId },
    })
    if (result.count !== new Set(urls).size) throw invalidPhoto()
  }
  await tx.issuePhotoUpload.updateMany({ where: { ...scope, draftId, ...(urls.length ? { url: { notIn: urls } } : {}) }, data: { draftId: null } })
}

async function removeIssuePhoto(photo: { id: string; storageKey: string; storageType: string }, now: Date) {
  const reply = await ensureCloudinaryConfigured().uploader.destroy(photo.storageKey, {
    resource_type: 'image', type: photo.storageType === 'authenticated' ? 'authenticated' : 'upload', invalidate: true,
  })
  if (reply.result !== 'ok' && reply.result !== 'not found') return 0
  const result = await prisma.issuePhotoUpload.updateMany({
    where: { id: photo.id, deletedAt: null },
    data: { deletedAt: now },
  })
  return result.count
}

export async function claimIssuePhotos(orderId: string, userId: string, requestId: string, urls: string[]) {
  if (!urls.length) return
  const photoScope = { orderId, userId, url: { in: urls } }
  await prisma.$transaction(async (tx) => {
    const result = await tx.issuePhotoUpload.updateMany({
      where: {
        ...photoScope,
        deletedAt: null,
        cleanupStartedAt: null,
        OR: [
          { claimedRequestId: null, draftId: null, createdAt: { gt: new Date(Date.now() - UPLOAD_MAX_AGE_MS) } },
          { claimedRequestId: null, draftId: requestId },
          { claimedRequestId: requestId },
        ],
      },
      data: { claimedRequestId: requestId, draftId: null },
    })
    if (result.count !== new Set(urls).size) {
      throw invalidPhoto()
    }
  })
}

export async function markIssuePhotosLinked(orderId: string, userId: string, requestId: string, urls: string[]) {
  if (!urls.length) return
  await prisma.issuePhotoUpload.updateMany({
    where: { orderId, userId, claimedRequestId: requestId, url: { in: urls }, linkedAt: null },
    data: { linkedAt: new Date() },
  })
}

export async function reconcileIssuePhotoReceipts(now = new Date()) {
  const photos = await prisma.issuePhotoUpload.findMany({
    where: {
      claimedRequestId: { not: null },
      linkedAt: null,
      deletedAt: null,
      OR: [{ receiptCheckedAt: null }, { receiptCheckedAt: { lte: new Date(now.getTime() - RECEIPT_RETRY_MS) } }],
    },
    orderBy: [{ receiptCheckedAt: 'asc' }, { id: 'asc' }],
    take: 100,
    select: { id: true, orderId: true, userId: true, claimedRequestId: true },
  })
  const checked = new Set<string>()
  for (const photo of photos) {
    const requestId = photo.claimedRequestId!
    const key = JSON.stringify([photo.orderId, photo.userId, requestId])
    if (checked.has(key)) continue
    checked.add(key)
    const where = { orderId: photo.orderId, userId: photo.userId, claimedRequestId: requestId, linkedAt: null }
    try {
      await prisma.issuePhotoUpload.updateMany({ where, data: { receiptCheckedAt: now } })
      const order = await loadCustomerOrderTarget(photo.orderId, photo.userId)
      const { receipt } = await callForOrder<{ receipt: { photos: string[]; createdAt: string } | null }>(
        order, `help/photo-receipts/${encodeURIComponent(requestId)}`,
      )
      if (!receipt) continue
      const createdAt = new Date(receipt.createdAt)
      if (Number.isNaN(createdAt.getTime())) continue
      await prisma.issuePhotoUpload.updateMany({
        where: { ...where, url: { in: receipt.photos } },
        data: { linkedAt: createdAt },
      })
    } catch {
      console.warn('[issue-photo-cleanup] Could not confirm report receipt for upload', photo.id)
    }
  }
}

export async function cleanAbandonedIssuePhotos(now = new Date()) {
  const eligible = {
    draftId: null,
    claimedRequestId: null,
    deletedAt: null,
    createdAt: { lte: new Date(now.getTime() - UPLOAD_MAX_AGE_MS) },
    OR: [{ cleanupStartedAt: null }, { cleanupStartedAt: { lte: new Date(now.getTime() - CLEANUP_RETRY_MS) } }],
  }
  const photos = await prisma.issuePhotoUpload.findMany({
    where: eligible,
    orderBy: { createdAt: 'asc' },
    take: 100,
    select: { id: true, storageKey: true, storageType: true },
  })
  let deleted = 0
  for (const photo of photos) {
    try {
      const begun = await prisma.issuePhotoUpload.updateMany({
        where: { ...eligible, id: photo.id },
        data: { cleanupStartedAt: now },
      })
      if (!begun.count) continue
      deleted += await removeIssuePhoto(photo, now)
    } catch {
      console.warn('[issue-photo-cleanup] Could not remove upload', photo.id)
    }
  }
  return deleted
}

export async function cleanCompletedIssuePhotos(now = new Date()) {
  const eligible = {
    linkedAt: { lte: new Date(now.getTime() - env.issuePhotoRetentionDays * DAY_MS) },
    deletedAt: null,
    claimedRequestId: { not: null },
    OR: [{ receiptCheckedAt: null }, { receiptCheckedAt: { lte: new Date(now.getTime() - RECEIPT_RETRY_MS) } }],
  }
  const photos = await prisma.issuePhotoUpload.findMany({
    where: eligible,
    orderBy: [{ receiptCheckedAt: 'asc' }, { id: 'asc' }],
    take: 100,
  })
  let deleted = 0
  for (const photo of photos) {
    try {
      const checked = await prisma.issuePhotoUpload.updateMany({
        where: { ...eligible, id: photo.id },
        data: { receiptCheckedAt: now },
      })
      if (!checked.count) continue
      const order = await loadCustomerOrderTarget(photo.orderId, photo.userId)
      const { expired } = await callForOrder<{ expired: boolean }>(
        order, `help/photo-receipts/${encodeURIComponent(photo.claimedRequestId!)}/expire`,
        { method: 'POST', body: { url: photo.url } },
      )
      if (!expired) continue
      await prisma.issuePhotoUpload.update({ where: { id: photo.id }, data: { cleanupStartedAt: now } })
      deleted += await removeIssuePhoto(photo, now)
    } catch {
      console.warn('[issue-photo-cleanup] Could not expire completed report photo', photo.id)
    }
  }
  return deleted
}
