// "Forgot password?": an emailed code sets a new password and signs the account out everywhere.
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import app from '../../src/app'
import * as mailer from '../../src/config/mailer'
import { kvDel } from '../../src/lib/kvStore'
import prisma from '../../src/lib/prisma'

const post = (path: string, body: object) => request(app).post(`/api/auth${path}`).set('x-client-type', 'native').send(body)

describe('forgot password', () => {
  let codes: string[]
  beforeEach(() => {
    codes = []
    vi.spyOn(mailer, 'sendMail').mockImplementation(async (mail) => {
      codes.push(mail.text.match(/\d{6}/)![0])
      return { delivered: true }
    })
  })
  afterEach(() => vi.restoreAllMocks())

  async function customer() {
    const email = `forgot-${randomUUID()}@example.test`
    const signedUp = await post('/register/customer', { fullName: 'Forgetful Customer', email, password: 'OldPassword1' })
    expect(signedUp.status).toBe(201)
    return { email, id: signedUp.body.user.id as string, refreshToken: signedUp.body.refreshToken as string }
  }

  it('sets a new password with the emailed code, once, and ends the old logins', async () => {
    const { email, id, refreshToken } = await customer()

    expect((await post('/forgot-password', { email: email.toUpperCase() })).status).toBe(200)
    // Tapping twice: same answer, no second email, and the first code still works.
    expect((await post('/forgot-password', { email })).status).toBe(200)
    expect(codes).toHaveLength(1)

    const wrong = codes[0] === '000000' ? '111111' : '000000'
    expect((await post('/reset-password-code', { email, code: wrong, password: 'NewPassword1' })).status).toBe(400)
    expect((await post('/reset-password-code', { email, code: codes[0]!, password: 'short' })).status).toBe(400)
    expect((await post('/reset-password-code', { email, code: codes[0]!, password: 'NewPassword1' })).status).toBe(200)
    expect((await post('/reset-password-code', { email, code: codes[0]!, password: 'Another1234' })).status).toBe(400)

    expect((await post('/login', { email, password: 'OldPassword1' })).status).toBe(401)
    expect((await post('/login', { email, password: 'NewPassword1' })).status).toBe(200)
    expect((await post('/refresh', { refreshToken })).status).toBe(401)
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).isVerified).toBe(true)
  })

  it("answers a stranger's address the same way and sends nothing", async () => {
    const { email } = await customer()
    const known = await post('/forgot-password', { email })
    const unknown = await post('/forgot-password', { email: `nobody-${randomUUID()}@example.test` })
    expect(unknown.status).toBe(known.status)
    expect(unknown.body.message).toBe(known.body.message)
    expect(codes).toHaveLength(1)
  })

  it('can be asked again at once when the email could not be sent', async () => {
    const { email, id } = await customer()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(mailer.sendMail).mockRejectedValueOnce(new Error('mail is down'))
    expect((await post('/forgot-password', { email })).status).toBe(503)
    expect((await post('/forgot-password', { email })).status).toBe(200)
    expect(codes).toHaveLength(1)
    await kvDel(`otp:password-reset:cooldown:${id}`)
    expect((await post('/forgot-password', { email })).status).toBe(200)
    expect(codes).toHaveLength(2)
  })
})
