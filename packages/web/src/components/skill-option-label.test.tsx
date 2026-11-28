import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { SkillOptionLabel } from './skill-option-label'

const skill = (patch: Partial<RunnerSkill>) => ({ id: 'om-fix', name: 'om-fix', ...patch }) as RunnerSkill

describe('SkillOptionLabel', () => {
  it('shows the description and drops the path when both exist', () => {
    const { container } = render(<SkillOptionLabel skill={skill({ description: 'Fix a bug', path: '/very/long/path' })} emphasized={false} />)
    expect(container.textContent).toContain('Fix a bug')
    expect(container.textContent).not.toContain('/very/long/path')
  })

  it('falls back to the path without a description', () => {
    const { container } = render(<SkillOptionLabel skill={skill({ path: '/very/long/path' })} emphasized />)
    expect(container.textContent).toContain('/very/long/path')
  })
})
