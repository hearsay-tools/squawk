import { describe, expect, it, vi } from 'vitest'
import { readProductIdentity, type DisplayIdentity } from '../../product-identity'
import { conversationDeliveryExplanation } from '@/routes/task-thread/conversation-presentation'

const state = vi.hoisted(() => ({ identity: undefined as DisplayIdentity | undefined }))
vi.mock('./product-name', async importOriginal => {
  const actual = await importOriginal<typeof import('./product-name')>()
  return {
    ...actual,
    productCommand: () => actual.productCommand(state.identity),
  }
})

describe('browser command hints', () => {
  it('names the command that resumes an owned worker', () => {
    state.identity = readProductIdentity()
    expect(conversationDeliveryExplanation({ delivery: 'not-delivered', state: 'continuation-required' }, undefined))
      .toContain(`with ${state.identity.command} worker resume`)
  })
})
