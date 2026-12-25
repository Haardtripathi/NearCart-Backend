// A lost or stolen phone: a new password ends the login on it, and it shows no more messages.
import { randomUUID } from 'node:crypto'

import request from 'supertest'
import { expect, it } from 'vitest'

import app from '../../src/app'
import prisma from '../../src/lib/prisma'

const OLD = 'GoodPassword1'
const NEW = 'BrandNewOne2'
const call = (path: string, body: object, token = '') =>
  request(app).post(`/api/auth${path}`).set('x-client-type', 'native').set('Authorization', `Bearer ${token}`).send(body)

it('logs every other phone out, and this one goes on', async () => {
  const email = `password-${randomUUID()}@example.test`
  const { body: here } = await call('/register/customer', { fullName: 'Phone Loser', email, password: OLD })
  const { body: stolen } = await call('/login', { email, password: OLD })
  const ownerId = here.user.id as string
  const [mine, other] = [`ExponentPushToken[mine-${ownerId}]`, `ExponentPushToken[other-${ownerId}]`]
  await prisma.deviceToken.createMany({ data: [mine, other].map((expoPushToken) => ({ ownerId, expoPushToken })) })

  expect((await call('/change-password', { currentPassword: OLD, newPassword: NEW })).status).toBe(401)
  expect((await call('/change-password', { currentPassword: 'not-this-one', newPassword: NEW }, here.accessToken)).status).toBe(403)
  expect((await call('/change-password', { currentPassword: OLD, newPassword: 'short' }, here.accessToken)).status).toBe(400)

  const changed = await call('/change-password', { currentPassword: OLD, newPassword: NEW, expoPushToken: mine }, here.accessToken)
  expect(changed.status).toBe(200)
  expect((await call('/refresh', { refreshToken: stolen.refreshToken })).status).toBe(401)
  expect((await call('/refresh', { refreshToken: changed.body.refreshToken })).status).toBe(200)
  expect((await prisma.deviceToken.findMany({ where: { ownerId } })).map((row) => row.expoPushToken)).toEqual([mine])
  expect((await call('/login', { email, password: OLD })).status).toBe(401)
  expect((await call('/login', { email, password: NEW })).status).toBe(200)
})
