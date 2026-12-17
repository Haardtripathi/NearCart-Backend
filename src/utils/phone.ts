import { z } from 'zod'

/**
 * Indian mobile numbers only (every customer, shop and driver is in India): 10 digits starting
 * 6-9, optionally written with +91 / 91 / 0 and spaces or dashes. Addresses used to accept any
 * 6+ characters — an 11-digit "33333333333" was saved and reached checkout (found 2026-09-26).
 * Returns the bare 10 digits, or null when it isn't a valid mobile number.
 */
export function normalizeIndianMobile(value: string): string | null {
  const digits = value.replace(/[\s\-().]/g, '').replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '')
  return /^[6-9]\d{9}$/.test(digits) ? digits : null
}

export const INDIAN_MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number'

/** How an account's phone is saved, so one number typed two ways is still one number. */
export function toAccountPhone(value: string): string | null {
  const digits = normalizeIndianMobile(value)
  return digits ? `+91${digits}` : null
}

/** Every way an older row may hold this number, for "is it already taken" lookups. */
export function accountPhoneVariants(value: string): string[] {
  const digits = normalizeIndianMobile(value)
  return digits ? [`+91${digits}`, digits, `91${digits}`, `0${digits}`] : [value]
}

/** Blank stays blank; anything else must be a real mobile number and is saved as +91XXXXXXXXXX. */
export const optionalAccountPhone = z
  .string()
  .trim()
  .refine((value) => value === '' || toAccountPhone(value) !== null, INDIAN_MOBILE_MESSAGE)
  .transform((value) => toAccountPhone(value) ?? '')
  .optional()
