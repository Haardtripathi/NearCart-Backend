// The email was typed wrong at sign-up: the code never comes, and without a confirmed email nobody can order.
import { randomInt, randomUUID } from 'node:crypto'

import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import app from '../../src/app'
import * as mailer from '../../src/config/mailer'
import prisma from '../../src/lib/prisma'

const PASSWORD = 'GoodPassword1'
const phone = () => `9${String(randomInt(1_000_000_000)).padStart(9, '0')}`
const address = (name: string) => `${name}-${randomUUID()}@example.test`
const call = (path: string, body: object, token = '') =>
  request(app).post(`/api/auth${path}`).set('x-client-type', 'native').set('Authorization', `Bearer ${token}`).send(body)

describe('another email for the same account', () => {
  let mails: Array<{ to: string; subject: string; text: string }>
  beforeEach(() => {
    mails = []
    vi.spyOn(mailer, 'sendMail').mockImplementation(async (mail) => (mails.push(mail), { delivered: true }))
  })
  afterEach(() => vi.restoreAllMocks())

  const codeFor = (email: string) => mails.filter((mail) => mail.to === email).at(-1)!.text.match(/\d{6}/)![0]
  async function signUp(email: string, number?: string) {
    const { status, body } = await call('/register/customer', { fullName: 'Customer With Typo', email, password: PASSWORD, phone: number })
    expect(status).toBe(201)
    return { id: body.user.id as string, token: body.accessToken as string }
  }

  it('moves the account after the code from the new address, and confirms it with that', async () => {
    const wrong = address('typo')
    const right = address('right')
    const { id, token } = await signUp(wrong)

    expect((await call('/change-email', { email: right, password: 'not-this-one' }, token)).status).toBe(403)
    const secondTypo = address('typo2')
    expect((await call('/change-email', { email: secondTypo, password: PASSWORD }, token)).status).toBe(200)
    expect((await call('/change-email', { email: right.toUpperCase(), password: PASSWORD }, token)).status).toBe(200)
    // The code belongs to the address it was sent to.
    expect((await call('/change-email/confirm', { email: right, code: codeFor(secondTypo) }, token)).status).toBe(400)
    expect((await call('/change-email/confirm', { email: right, code: codeFor(right) }, token)).status).toBe(200)

    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ email: right, isVerified: true })
    expect((await call('/login', { email: right, password: PASSWORD })).status).toBe(200)
    // The wrong address belongs to somebody else: no mail about this account.
    expect(mails.some((mail) => mail.to === wrong)).toBe(false)

    // Later, to a newer one: the old address, which was confirmed, hears about it.
    const newer = address('newer')
    await call('/change-email', { email: newer, password: PASSWORD }, token)
    expect((await call('/change-email/confirm', { email: newer, code: codeFor(newer) }, token)).status).toBe(200)
    expect(mails.at(-1)).toMatchObject({ to: right, subject: expect.stringContaining('email was changed') })
  })

  it("refuses somebody else's address", async () => {
    const taken = address('taken')
    await signUp(taken)
    const { token } = await signUp(address('mine'))
    expect((await call('/change-email', { email: taken, password: PASSWORD }, token)).status).toBe(409)
    expect(mails).toHaveLength(0)
  })

  it('lets the person sign up again with the same phone number, but only while the first try was never finished', async () => {
    const number = phone()
    const first = await signUp(address('first-try'), number)
    const second = await signUp(address('second-try'), number)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.id } })).phone).toBeNull()

    await prisma.user.update({ where: { id: second.id }, data: { isVerified: true } })
    const third = await call('/register/customer', { fullName: 'Somebody Else', email: address('third'), password: PASSWORD, phone: number })
    expect([third.status, third.body.message]).toEqual([409, 'An account with this phone number already exists'])
  })
})
