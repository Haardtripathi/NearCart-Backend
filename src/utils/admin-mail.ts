import { sendMail } from '../config/mailer'
import prisma from '../lib/prisma'

/** The same mail to every NearCart admin, one paragraph per line. */
export async function emailAdmins(subject: string, lines: string[]): Promise<void> {
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { email: true } })
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  for (const admin of admins) {
    await sendMail({
      to: admin.email,
      subject,
      text: lines.join('\n\n'),
      html: lines.map((line) => `<p>${escape(line)}</p>`).join(''),
    })
  }
}
