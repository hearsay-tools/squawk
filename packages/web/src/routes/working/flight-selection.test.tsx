// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { NOW, RUN_STATUS, run } from './activity.testkit'
import { FlightList } from './flight-list'
import { flightRows, type FlightRow } from './flight-model'
import { flightLayout } from './flight-layout'
import { FlightScope } from './flight-scope'
import { useFlightSelection } from './use-flight-selection'

afterEach(cleanup)

function row(id: string) {
  const summary = toRunSummary(makeRunRecord({ id, title: `Task ${id}`, status: RUN_STATUS.running }))
  return flightRows([{ key: `p/${id}`, run: summary, projectId: 'p', position: undefined, live: run({ runId: id }) }], NOW)[0]!
}
const a = row('a'), b = row('b'), c = row('c')
const remote: FlightRow = { ...a, run: { ...a.run, title: 'Elsewhere task' }, key: 'host/p/a', group: 'Running', global: {
  hostId: 'host', project: undefined, tags: [], projectName: 'Elsewhere', run: { ...a.run, projectId: 'p' },
} }
const all = [a, b, c, remote]
function Board({ ordered, rows, wide }: { ordered: FlightRow[]; rows: FlightRow[]; wide: boolean }) {
  const selection = useFlightSelection(ordered, rows, wide)
  return <>
    <input aria-label="Search" />
    <div ref={selection.list} tabIndex={-1} onKeyDown={selection.onKeyDown} data-testid="rows"><FlightList rows={rows} total={ordered.length} selection={selection} /><a href="#more">More matches</a></div>
    {wide && !selection.pin && <FlightScope layout={flightLayout(rows, [], NOW, 400)}
      hoveredKey={selection.hover} onHover={selection.setHover} onActivate={selection.activate} />}
    <output>{selection.current?.key}</output>
  </>
}
function draw(ordered = all, rows = ordered, wide = true) {
  return <MemoryRouter><Routes>
    <Route path="/" element={<Board ordered={ordered} rows={rows} wide={wide} />} />
    <Route path="/p/p/tasks/:id" element={<div>Thread</div>} />
  </Routes></MemoryRouter>
}
const element = (task: FlightRow) => document.querySelector<HTMLElement>(`[data-flight-key="${task.key}"]`)!
const selected = () => document.querySelector('[data-flight-key][aria-current="true"]')
const press = (key: string, target = document.activeElement ?? document.body) => fireEvent.keyDown(target, { key })

it.each(['j', 'k', 'ArrowUp', 'ArrowDown'])('selects the first local task with %s and stays at the ends', key => {
  render(draw())
  expect(selected()).toBeNull()
  press(key, element(b))
  expect(selected()).toBe(element(a))
  press('ArrowUp')
  expect(document.activeElement).toBe(element(a))
  press('j'); press('ArrowDown'); press('j')
  expect(selected()).toBe(element(c))
  press('k'); press('Enter')
  expect(screen.getByText('Thread')).toBeTruthy()
})

it('pins by key across reordering and filters, moving from a hidden pin in the full order', () => {
  const view = render(draw())
  view.rerender(draw([c, b, a]))
  expect(screen.getByRole('status').textContent).toBe('')
  fireEvent.click(element(b))
  view.rerender(draw(all, [a, c]))
  expect(selected()).toBeNull()
  expect(screen.getByRole('status').textContent).toBe(b.key)
  press('j'); expect(selected()).toBe(element(c))
  press('k'); expect(selected()).toBe(element(a))
  view.rerender(draw([c, b]))
  press('k'); expect(selected()).toBe(element(c))
})

it.each(['row', 'dot'])('opens a task from its %s, and Escape gives the dial back with the focus on the row', from => {
  render(draw())
  expect(screen.getByRole('status').textContent).toBe('')
  const dot = screen.getByRole('button', { name: /Task b/ })
  if (from === 'dot') act(() => dot.focus())
  fireEvent.click(from === 'dot' ? dot : element(b))
  expect(screen.queryByRole('group', { name: 'Tasks in flight' })).toBeNull()
  expect(document.activeElement).toBe(element(b))
  const search = screen.getByRole('textbox')
  act(() => search.focus())
  press('Escape')
  expect(selected()).toBe(element(b))
  act(() => search.blur())
  press('Escape')
  expect(selected()).toBeNull()
  expect(screen.getByRole('group', { name: 'Tasks in flight' })).toBeTruthy()
  expect(document.activeElement).toBe(element(b))
  press('j')
  expect(selected()).toBe(element(c))
})

it.each(['j', 'ArrowDown', 'ArrowUp'])('gives the focus to the list when a filter hides the row of the closed task, and %s goes on', key => {
  const view = render(draw())
  fireEvent.click(element(b))
  view.rerender(draw(all, [a, c]))
  press('Escape')
  expect(screen.getByRole('group', { name: 'Tasks in flight' })).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByTestId('rows'))
  press(key)
  expect(selected()).toBe(element(a))
})

it.each(['ArrowDown', 'ArrowUp'])('leaves %s to a link below the rows', key => {
  render(draw())
  const link = screen.getByRole('link', { name: 'More matches' })
  act(() => link.focus())
  expect(press(key)).toBe(true)
  expect(selected()).toBeNull()
  expect(document.activeElement).toBe(link)
})

it('links hover both ways without selecting and ignores typing, overlays and Enter outside a row', () => {
  render(draw())
  const dot = screen.getByRole('button', { name: /Task b/ })
  fireEvent.mouseEnter(element(b))
  expect(dot.dataset.highlighted).toBe('true')
  fireEvent.mouseLeave(element(b)); fireEvent.mouseEnter(dot)
  expect(element(b).dataset.highlighted).toBe('true')
  press('j', screen.getByRole('textbox'))
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  document.body.append(dialog)
  press('k'); press('ArrowDown', element(a))
  dialog.remove()
  expect(selected()).toBeNull()
  fireEvent.click(dot); press('Enter', document.body)
  expect(selected()).toBe(element(b))
  expect(press('Enter', element(a).querySelector('a')!)).toBe(true)
})

it('highlights only the matching host and never locks a remote mark with the same ids', () => {
  render(draw())
  const mark = screen.getByRole('button', { name: /Elsewhere task · host/ })
  const local = screen.getByRole('button', { name: /Task a · This server/ })
  const row = screen.getByRole('link', { name: 'Elsewhere task' }).closest('li')!
  fireEvent.mouseEnter(row)
  expect(mark.dataset.highlighted).toBe('true')
  expect(local.dataset.highlighted).toBe('false')
  fireEvent.mouseLeave(row); fireEvent.mouseEnter(mark)
  expect(row.dataset.highlighted).toBe('true')
  expect(element(a).dataset.highlighted).toBe('false')
  fireEvent.click(mark)
  expect(selected()).toBeNull()
})

it('clears selection on narrowing and only moves focus until the page widens again', () => {
  const view = render(draw())
  fireEvent.click(element(b))
  view.rerender(draw(all, all, false))
  expect(selected()).toBeNull()
  press('j'); expect(document.activeElement).toBe(element(c))
  press('ArrowUp'); expect(document.activeElement).toBe(element(b))
  expect(selected()).toBeNull()
  view.rerender(draw())
  expect(screen.getByRole('status').textContent).toBe('')
  expect(screen.getByRole('group', { name: 'Tasks in flight' })).toBeTruthy()
})
