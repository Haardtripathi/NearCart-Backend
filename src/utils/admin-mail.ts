import { sendMail } from '../config/mailer'
import prisma from '../lib/prisma'
import { escapeHtml } from './html'

/** The same mail to every NearCart admin, one paragraph per line. */
export async function emailAdmins(subject: string, lines: string[]): Promise<void> {
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { email: true } })

  for (const admin of admins) {
    await sendMail({
      to: admin.email,
      subject,
      text: lines.join('\n\n'),
      html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(''),
    })
  }
}
