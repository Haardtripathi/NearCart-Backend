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

const startEmailChangeSchema = z.object({
  email: z.string().trim().max(200).email('Email must be valid'),
  password: z.string().min(1, 'Type your password').max(200),
})

const finishEmailChangeSchema = verifyOtpSchema.extend({
  email: z.string().trim().max(200).email('Email must be valid'),
})

type VerifyOtpInput = z.infer<typeof verifyOtpSchema>

export { finishEmailChangeSchema, forgotPasswordSchema, resetPasswordSchema, startEmailChangeSchema, verifyOtpSchema }
export type { VerifyOtpInput }
