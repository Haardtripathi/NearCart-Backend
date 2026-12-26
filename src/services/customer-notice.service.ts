import { sendMail } from '../config/mailer'
import env from '../config/env'
import prisma from '../lib/prisma'
import { escapeHtml } from '../utils/html'
import { sendPushToCustomer } from './push-notification.service'

/**
 * For what the customer asked to be told once ("tell me when..."). The request is gone after this, so
 * somebody without a registered phone (website only, alerts refused, logged out) gets an email instead.
 */
export async function tellCustomerOnce(userId: string, payload: Parameters<typeof sendPushToCustomer>[1]): Promise<void> {
  await sendPushToCustomer(userId, payload)
  if (await prisma.deviceToken.count({ where: { ownerId: userId } })) return

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, isVerified: true } })
  if (!user?.isVerified) return
  const text = `${payload.body} You asked us to tell you.`
  await sendMail({ to: user.email, subject: `${env.appName}: ${payload.title}`, text, html: `<p>${escapeHtml(text)}</p>` }).catch((error: unknown) =>
    console.error('Could not email a customer who asked to be told', error instanceof Error ? error.message : error),
  )
}
