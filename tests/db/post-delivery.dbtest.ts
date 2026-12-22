import { db } from '@/lib/config/database/connection'
import create from '@/pages/api/posts/create'
import edit from '@/pages/api/posts/update'
import { beginDelivery, syncChanges } from '@/lib/domain/posts/ring-delivery'
import { deleteAndWithdraw } from '@/lib/domain/posts/ringhub-removal'
import { queueTellLinkedSites } from '@/lib/webmentions/send'

jest.mock('@/lib/auth/server', () => ({ getSessionUser: async () => ({ id: 'publisher' }) }))
jest.mock('@/lib/server/http/csrf', () => ({ withCsrfProtection: (fn: unknown) => fn }))
jest.mock('@/lib/server/http/rate-limit', () => ({ withRateLimit: () => (fn: unknown) => fn }))
jest.mock('@/lib/webmentions/send', () => ({ queueTellLinkedSites: jest.fn() }))
jest.mock('@/lib/utils/sanitization/html', () => ({}))
const mockHub = { submitPost: jest.fn(), curatePost: jest.fn() }
jest.mock('@/lib/api/ringhub/ringhub-user-operations', () => ({
  createAuthenticatedRingHubClient: () => mockHub,
}))

const publishId = 'da63acb2-f679-4adb-90ab-93d5e10cc786'
const body = { title: 'Title', bodyText: 'My words', publishId }
const call = async (handler: typeof create, payload: object) => {
  let answer: any
  const res = {
    status() {
      return this
    },
    json(value: unknown) {
      answer = value
    },
  }
  await handler({ method: 'POST', body: payload } as any, res as any)
  return answer.post
}

beforeEach(async () => {
  jest.clearAllMocks()
  await db.ringDelivery.deleteMany({ where: { authorId: 'publisher' } })
  await db.user.deleteMany({ where: { id: 'publisher' } })
  await db.user.create({ data: { id: 'publisher', did: 'did:test:publisher', primaryHandle: 'publisher@local' } })
})
afterAll(() => db.$disconnect())

it('publishes once when two identical requests overlap', async () => {
  const [one, two] = await Promise.all([call(create, body), call(create, body)])
  expect(one.id).toBe(two.id)
  expect(await db.post.count({ where: { authorId: 'publisher' } })).toBe(1)
  expect(queueTellLinkedSites).toHaveBeenCalledTimes(1)
})

it('retries redaction and deletion after an outage without needing either mirror', async () => {
  const post = await call(create, body)
  const uri = 'https://local.test/post/' + post.id
  await beginDelivery(post.id, post.authorId, 'gardens', 'Gardens', uri)
  mockHub.submitPost.mockRejectedValueOnce(Error('offline'))
  await call(edit, { id: post.id, visibility: 'private' })
  const pending = () => db.ringDelivery.findMany({ where: { postId: post.id, dueAt: { not: null } } })
  expect(await pending()).toHaveLength(1)
  mockHub.submitPost.mockResolvedValue({ id: 'hub-id' })
  await syncChanges(await pending())
  expect(mockHub.submitPost).toHaveBeenLastCalledWith(
    'gardens',
    expect.objectContaining({
      uri,
      redact: true,
      updateOnly: true,
      metadata: expect.objectContaining({ title: '', textPreview: '', excerpt: '' }),
    }),
  )
  expect(await pending()).toHaveLength(0)
  const mirrored = await db.post.findUniqueOrThrow({ where: { id: post.id } })
  expect(mirrored.threadRingPostIds).toEqual({ gardens: 'hub-id' })
  mockHub.submitPost.mockRejectedValueOnce(Error('offline'))
  await deleteAndWithdraw({ ...post, author: { primaryHandle: 'publisher@local' }, threadRings: [] }, 'Removed')
  expect(await db.post.findUnique({ where: { id: post.id } })).toBeNull()
  expect(await pending()).toHaveLength(1)
  await syncChanges(await pending())
  expect(mockHub.curatePost).toHaveBeenCalledWith('hub-id', 'remove', expect.anything())
  expect(await pending()).toHaveLength(0)
})
