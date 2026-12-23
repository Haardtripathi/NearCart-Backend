import { schedule } from 'node-cron'

import { cleanAbandonedIssuePhotos, cleanCompletedIssuePhotos, reconcileIssuePhotoReceipts } from '../services/issue-photo-uploads.service'
import { expireInactiveHelpDrafts } from '../services/order-help-drafts.service'

export function registerIssuePhotoCleanup(): void {
  schedule('45 * * * *', () => {
    void expireInactiveHelpDrafts()
      .catch(() => console.warn('[issue-photo-cleanup] Draft expiry sweep failed'))
      .then(() => cleanAbandonedIssuePhotos())
      .catch(() => console.warn('[issue-photo-cleanup] Cleanup sweep failed'))
    reconcileIssuePhotoReceipts().catch(() => {
      console.warn('[issue-photo-cleanup] Receipt reconciliation sweep failed')
    })
    cleanCompletedIssuePhotos().catch(() => {
      console.warn('[issue-photo-cleanup] Completed report cleanup sweep failed')
    })
  })
}
