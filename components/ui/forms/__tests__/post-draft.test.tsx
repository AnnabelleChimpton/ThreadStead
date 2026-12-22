import React from 'react'
import { render, fireEvent, act } from '@testing-library/react'
import PostEditor from '../PostEditor'

jest.mock('next/router', () => ({ useRouter: () => ({ query: {} }) }))
jest.mock('@/components/ui/PixelIcon', () => ({ PixelIcon: () => null }))
jest.mock('@/components/ui/feedback/EmojiPicker', () => () => null)

beforeEach(() => {
  localStorage.clear()
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rings: [] }) })) as any
})

test('a failed publish restores only for its author and the same retry reuses its publish ID', async () => {
  const submit = jest.fn(async (_payload: any) => {
    throw Error('reply lost')
  })
  const editor = () => render(<PostEditor draftOwnerId="alice" onSubmit={submit} />)
  const first = editor()
  fireEvent.change(first.container.querySelector('#post-visibility')!, { target: { value: 'private' } })
  fireEvent.change(first.getByPlaceholderText(/Give your post/), { target: { value: 'Private' } })
  fireEvent.change(first.container.querySelector('textarea')!, { target: { value: 'Words' } })
  await act(async () => {
    fireEvent.submit(first.container.querySelector('form')!)
  })
  expect(submit).toHaveBeenCalledTimes(1)
  first.unmount()

  const other = render(<PostEditor draftOwnerId="bob" />)
  expect(other.queryByDisplayValue('Words')).toBeNull()
  other.unmount()

  const retry = editor()
  expect(retry.getByDisplayValue('Words')).toBeTruthy()
  await act(async () => {
    fireEvent.submit(retry.container.querySelector('form')!)
  })
  expect(submit.mock.calls[1][0]).toMatchObject({
    visibility: 'private',
    publishId: submit.mock.calls[0][0].publishId,
  })
  expect(submit.mock.calls[0][0].publishId).toBeTruthy()
})

test('a stalled membership fetch cannot spin the prompt composer', () => {
  global.fetch = jest.fn(() => new Promise(() => {})) as any
  let commits = 0
  render(
    <React.Profiler
      id="prompt"
      onRender={() => {
        if (++commits > 12) throw Error('Unbounded render loop')
      }}
    >
      <PostEditor respondingToPrompt={{ id: 'p', title: 'Prompt', threadRingSlug: 'hello' }} />
    </React.Profiler>,
  )
  expect(commits).toBeLessThan(12)
})
