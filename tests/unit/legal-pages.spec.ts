import request from 'supertest'
import { describe, expect, it } from 'vitest'

import app from '../../src/app'

describe('privacy policy and terms', () => {
  it.each([
    ['privacy', 'Privacy policy', 'href="terms"'],
    ['terms', 'Terms', 'href="privacy"'],
  ])('%s is a page anyone can open', async (path, title, link) => {
    const response = await request(app).get(`/api/public/${path}`)
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toContain('text/html')
    expect(response.text).toContain(`<h1>${title}</h1>`)
    expect(response.text).toContain(link)
    expect(response.text).toContain('mailto:')
  })
})
