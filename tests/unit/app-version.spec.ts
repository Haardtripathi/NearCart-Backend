import { describe, expect, it } from 'vitest'

import { appUpdate, compareVersions } from '../../src/utils/app-version'

describe('app versions', () => {
  it('compares by number, not by letter', () => {
    expect([compareVersions('1.10.0', '1.9.4'), compareVersions('1.2', '1.2.0'), compareVersions('0.9.9', '1.0.0')]).toEqual([1, 0, -1])
  })

  it('asks old apps to update, hints newer ones, and stays quiet when nothing is set', () => {
    const released = { minVersion: '1.2.0', latestVersion: '1.4.0', url: 'store' }
    expect(['1.1.9', '1.3.0', '1.4.0', '2.0.0'].map((version) => appUpdate(version, released).update)).toEqual(['REQUIRED', 'AVAILABLE', null, null])
    expect(appUpdate('0.0.1', { minVersion: '', latestVersion: '', url: 'store' })).toEqual({ update: null, url: 'store' })
  })
})
