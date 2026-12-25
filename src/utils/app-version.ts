/** -1, 0 or 1: "1.10.0" is newer than "1.9.4". */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split('.').map((part) => Number.parseInt(part, 10) || 0))
  for (let index = 0; index < 3; index += 1) {
    const difference = (left?.[index] ?? 0) - (right?.[index] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}

interface Released {
  /** Older apps can't be used any more. Empty = all fine. */
  minVersion: string
  latestVersion: string
  url: string
}

/** What an app of this version is told: it must update, it may, or nothing. */
export function appUpdate(version: string, { minVersion, latestVersion, url }: Released) {
  const update = minVersion && compareVersions(version, minVersion) < 0
    ? 'REQUIRED' as const
    : latestVersion && compareVersions(version, latestVersion) < 0 ? 'AVAILABLE' as const : null
  return { update, url }
}
