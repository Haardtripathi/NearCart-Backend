import { z } from 'zod'

import { passwordSchema } from './auth.validation'

const verifyOtpSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be a 6-digit number'),
})

const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Email must be valid'),
})

const resetPasswordSchema = verifyOtpSchema.extend({
  email: z.string().trim().email('Email must be valid'),
  password: passwordSchema,
})

type VerifyOtpInput = z.infer<typeof verifyOtpSchema>

export { forgotPasswordSchema, resetPasswordSchema, verifyOtpSchema }
export type { VerifyOtpInput }
