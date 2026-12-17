import prisma from '../lib/prisma'
import { kvDel, kvSetNx } from '../lib/kvStore'
import { sendInventoryShopOpenReminder } from './inventory-client.service'
import { getShopTodayStatus } from '../utils/shop-availability'
import { PUBLIC_SHOP_WHERE } from './public-storefront.service'

/**
 * Daily nudge to shops that haven't confirmed they're open today.
 *
 * `utils/shop-availability.ts` blocks cart-validate and checkout for any shop whose owner hasn't
 * confirmed "we're open" for the current India-local day. That's deliberate — it stops customers
 * ordering from a shop that never opened — but it has a sharp edge: an owner who simply forgets
 * gets zero orders all day, sees nothing wrong in their own app, and has no idea why. This closes
 * that loop.
 *
 * The sweep runs on THIS side because this is where the flag lives, so "which shops are
 * unconfirmed" is one indexed query rather than a question asked of every organization in turn.
 * The push itself is sent by NearCart-Inventory (the Partner app talks only to that backend, so
 * the staff device tokens are there), via the internal marketplace bridge.
 */

const SHOP_LOCAL_TIME_ZONE = 'Asia/Kolkata'

/** Cap per tick. Bounds both the outbound bridge calls and the work one tick can do, the same
 *  reasoning as the sweeps on the Inventory side. */
const REMINDER_BATCH_SIZE = 200

/** How many bridge calls may be in flight at once. Each is a real HTTP round trip to the other
 *  backend; firing all 200 at once would spike it far harder than a customer ever does. */
const REMINDER_CONCURRENCY = 5

function shopLocalDayKey(date: Date): string {
  // en-CA formats as YYYY-MM-DD, matching utils/shop-availability.ts's own day key so the two
  // agree on where "today" starts.
  return date.toLocaleDateString('en-CA', { timeZone: SHOP_LOCAL_TIME_ZONE })
}

/**
 * The instant the current India-local day began, as a UTC `Date`, so the unconfirmed check can be
 * a plain indexed `todayStatusUpdatedAt < startOfDay` comparison in SQL rather than reading every
 * shop and comparing day keys in JS.
 */
function startOfShopLocalDay(now: Date): Date {
  const dayKey = shopLocalDayKey(now)
  // IST is a fixed +05:30 with no DST, so the local midnight is unambiguous.
  return new Date(`${dayKey}T00:00:00+05:30`)
}

interface UnconfirmedShop {
  id: string
  name: string
  inventoryOrganizationId: string | null
  inventoryBranchId: string | null
}

function reminderKey(shopId: string, dayKey: string): string {
  return `shop-open-reminder:${shopId}:${dayKey}`
}

/**
 * Durable record of "this shop was reminded on this local day", kept as an AuditLog row
 * (entityType SHOP_OPEN_REMINDER, entityId `<shopId>:<dayKey>`, indexed) so no schema change is
 * needed. The kv claim alone lives in process memory when Redis isn't configured, so a restart
 * between 06:00 and 11:00 used to forget every claim and remind every unconfirmed shop again.
 * Written only after a successful send — a failed send stays retryable.
 */
const REMINDER_AUDIT_ENTITY = 'SHOP_OPEN_REMINDER'
const REMINDER_AUDIT_ACTION = 'SHOP_OPEN_REMINDER_SENT'

function reminderAuditId(shopId: string, dayKey: string): string {
  return `${shopId}:${dayKey}`
}

async function findAlreadyRemindedShopIds(shops: UnconfirmedShop[], dayKey: string): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({
    where: {
      entityType: REMINDER_AUDIT_ENTITY,
      entityId: { in: shops.map((shop) => reminderAuditId(shop.id, dayKey)) },
    },
    select: { entityId: true },
  })
  const reminded = new Set(rows.map((row) => row.entityId))
  return new Set(shops.filter((shop) => reminded.has(reminderAuditId(shop.id, dayKey))).map((shop) => shop.id))
}

/**
 * Reminds one Inventory organization about all of its unconfirmed shops in ONE bridge call.
 *
 * Audit 2026-12-09: this used to be one call per shop, and the Inventory side pushed every call to
 * every member of the org — so an owner with three branch shops got three identical pushes, and a
 * cashier scoped to one branch got the other branches' too. Now the branches are named and the
 * Inventory side picks the managers who can act on them, one push each.
 *
 * Each shop is still claimed once per local day (`kvSetNx`, Redis-backed when configured, plus the
 * durable AuditLog record above so the claim survives a restart without Redis), but a
 * claim is RELEASED again when the bridge call fails — previously the key was written before the
 * send, so a single failed call (Inventory restarting, a timeout) silently cancelled that shop's
 * reminder for the rest of the day despite the "retried on the next tick" promise below.
 */
async function remindOneOrganization(
  organizationId: string,
  shops: UnconfirmedShop[],
  dayKey: string,
): Promise<number> {
  const alreadyReminded = await findAlreadyRemindedShopIds(shops, dayKey)
  const claimed: UnconfirmedShop[] = []
  for (const shop of shops) {
    if (alreadyReminded.has(shop.id)) {
      continue
    }
    if (await kvSetNx(reminderKey(shop.id, dayKey), '1', 20 * 60 * 60)) {
      claimed.push(shop)
    }
  }

  if (claimed.length === 0) {
    return 0
  }

  // A shop linked to the whole org (no branch) concerns everyone, so no branch narrowing.
  const branchIds = claimed.some((shop) => !shop.inventoryBranchId)
    ? undefined
    : [...new Set(claimed.map((shop) => shop.inventoryBranchId as string))]

  try {
    await sendInventoryShopOpenReminder({ organizationId, branchIds })
  } catch (error) {
    await Promise.all(claimed.map((shop) => kvDel(reminderKey(shop.id, dayKey)).catch(() => undefined)))
    throw error
  }

  try {
    await prisma.auditLog.createMany({
      data: claimed.map((shop) => ({
        actorId: null,
        actorType: 'SYSTEM',
        action: REMINDER_AUDIT_ACTION,
        entityType: REMINDER_AUDIT_ENTITY,
        entityId: reminderAuditId(shop.id, dayKey),
      })),
    })
  } catch (error) {
    // The reminder went out; losing the durable record only risks one repeat after a restart.
    console.warn(
      '[shop-open-reminder] Could not record sent reminders',
      error instanceof Error ? error.message : error,
    )
  }

  return claimed.length
}

/**
 * Finds every listed shop that hasn't confirmed today and asks its back office to nudge the
 * managers. Never throws: an organization whose bridge call fails is skipped and retried on the
 * next tick, because a reminder that fails must not stop the rest of the batch going out.
 */
async function sendShopOpenReminders(): Promise<{ considered: number; reminded: number }> {
  const now = new Date()
  const startOfToday = startOfShopLocalDay(now)
  const dayKey = shopLocalDayKey(now)

  const candidates = await prisma.shop.findMany({
    where: {
      ...PUBLIC_SHOP_WHERE,
      inventoryOrganizationId: { not: null },
      OR: [
        { todayStatusUpdatedAt: null },
        // The extra hours catch shops that confirmed after midnight for the night before; the
        // business-day check below decides.
        { todayStatusUpdatedAt: { lt: new Date(startOfToday.getTime() + 6 * 60 * 60_000) } },
      ],
    },
    select: {
      id: true,
      name: true,
      inventoryOrganizationId: true,
      inventoryBranchId: true,
      isOpenToday: true,
      todayStatusUpdatedAt: true,
      openingTime: true,
      closingTime: true,
    },
    orderBy: { id: 'asc' },
    take: REMINDER_BATCH_SIZE,
  })
  const shops = candidates.filter((shop) => getShopTodayStatus(shop, now) === 'PENDING_CONFIRMATION')

  const byOrganization = new Map<string, UnconfirmedShop[]>()
  for (const shop of shops) {
    const organizationId = shop.inventoryOrganizationId as string
    byOrganization.set(organizationId, [...(byOrganization.get(organizationId) ?? []), shop])
  }

  let reminded = 0
  const queue = [...byOrganization.entries()]

  const workers = Array.from({ length: Math.min(REMINDER_CONCURRENCY, queue.length) }, async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const [organizationId, orgShops] = entry
      try {
        reminded += await remindOneOrganization(organizationId, orgShops, dayKey)
      } catch (error) {
        console.warn(
          `[shop-open-reminder] Could not remind ${orgShops.map((shop) => shop.name).join(', ')} (org ${organizationId})`,
          error instanceof Error ? error.message : error,
        )
      }
    }
  })

  await Promise.all(workers)

  return { considered: shops.length, reminded }
}

export { sendShopOpenReminders }
