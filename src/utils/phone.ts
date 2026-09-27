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
