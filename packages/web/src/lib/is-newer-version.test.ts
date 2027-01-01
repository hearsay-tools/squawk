// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isNewerVersion } from '@open-mercato/cezar-api-client/contract/version'

describe('isNewerVersion', () => {
  it.each([
    ['1.2.10', '1.2.9', true],
    ['2.0.0', '1.99.99', true],
    ['1.2.3', '1.2.3', false],
    ['1.2.2', '1.2.3', false],
    ['1.2.3-nightly.1', '1.2.3', false],
    ['1.2.3-nightly.20270101.133.10', '1.2.3-nightly.20270101.133.2', true],
    ['1.2.3', '1.2.3-dev.42', true],
    ['1.2.3+new', '1.2.3+old', false],
    ['2.0.0', 'unknown', false],
  ])('compares %s against %s numerically', (candidate, current, expected) => {
    expect(isNewerVersion(candidate, current)).toBe(expected)
  })
})
