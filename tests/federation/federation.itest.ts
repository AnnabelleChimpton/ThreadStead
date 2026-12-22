/**
 * Federation integration tests (E2): the real RingHubClient against a real
 * RingHub booted by the harness (see harness/global-setup.ts).
 *
 * Every response also passes through the contract schemas (A2) inside the
 * client — NODE_ENV=test puts validation in enforce mode, so any hub↔client
 * shape drift fails these tests loudly. The regression cases from the 2026-07
 * incident (submit returning `{}`, badges returning `badge: {}`) are asserted
 * explicitly below on top of that.
 *
 * Run with: npm run test:federation
 */
import { RingHubClient, RingHubClientError } from '@/lib/api/ringhub/ringhub-client'
import { RingHubAuthError } from '@/lib/api/ringhub/ringhub-errors'
import { makeTestClient, makePublicTestClient, getRuntime } from './harness/test-client'
import {
  executeOrphanRemoval,
  planOrphanRemoval,
  scanForOrphanPostRefs,
} from '@/lib/domain/threadrings/orphan-postrefs'
import * as ringHubClientModule from '@/lib/api/ringhub/ringhub-client'
import { createAuthenticatedRingHubClient } from '@/lib/api/ringhub/ringhub-user-operations'
import { removePostFromRingHub } from '@/lib/domain/posts/ringhub-removal'
import {
  leaveUserRingsOnHub,
  listUserRingMemberships,
  ownedRings,
  removeUserPostsFromRingHub,
  sharedOwnedRings,
} from '@/lib/domain/users/account-removal'
import { listOwnershipCandidates, transferRingOwnership } from '@/lib/domain/threadrings/ownership-transfer'
import { deleteEmptyRing, LISTING_SQL, parseListing, reasonToKeep } from '@/lib/domain/threadrings/empty-rings'
import { ApiError } from '@/lib/api/errors'
import { execSync } from 'child_process'
import { buildPostUri } from '@/lib/domain/posts/ringhub-metadata'
import { NOT_A_MEMBER_REASON, PUBLIC_ONLY_REASON, REMOVED_BEFORE_REASON, postToRings } from '@/lib/domain/posts/ring-submission'
import { sendPostToRings } from '@/lib/domain/posts/send-to-rings'
import { clearCache } from '@/lib/api/ringhub/ringhub-cache'
import { publicRingsOf } from '@/lib/pixel-homes/street-rings'
import { ringMemberDids } from '@/lib/pixel-homes/ring-walk'

// removePostFromRingHub signs as the post's author through this factory, which
// in the app maps a ThreadStead user id to their DID keypair (DB-backed).
// Here the "user id" names a harness actor; the hub side stays real.
jest.mock('@/lib/api/ringhub/ringhub-user-operations', () => ({
  createAuthenticatedRingHubClient: jest.fn(),
}))

// sendPostToRings also writes ThreadStead's mirrors (Post.threadRingPostIds,
// PostThreadRing). This in-memory stand-in records them; the hub stays real.
const mockLocalDb = {
  postRingIds: new Map<string, Record<string, string>>(),
  rings: [] as { id: string; slug: string; name: string }[],
  links: [] as { postId: string; threadRingId: string }[],
}
jest.mock('@/lib/config/database/connection', () => ({
  db: {
    post: {
      findUnique: jest.fn(async ({ where }: any) => ({ threadRingPostIds: mockLocalDb.postRingIds.get(where.id) ?? null })),
      update: jest.fn(async ({ where, data }: any) => mockLocalDb.postRingIds.set(where.id, data.threadRingPostIds)),
      // removeUserPostsFromRingHub: the deleted account's ring posts (set per test)
      findMany: jest.fn(async () => []),
    },
    // who still has a signing key here, by user id or DID (set per test)
    userDID: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    // transferRingOwnership / listOwnershipCandidates: residents and the local owner mirror (set per test)
    user: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    // sendPostToRings reads findMany for new mirror rows' owners
    ringHubOwnership: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      upsert: jest.fn(async () => ({})),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    threadRingMember: { updateMany: jest.fn(async () => ({ count: 0 })) },
    threadRing: {
      findMany: jest.fn(async ({ where }: any) => mockLocalDb.rings.filter((r) => where.slug.in.includes(r.slug))),
      upsert: jest.fn(async ({ create: data }: any) => {
        const ring = { id: `local-${data.slug}`, slug: data.slug, name: data.name }
        mockLocalDb.rings.push(ring)
        return ring
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
      // forgetRing, after the hub deletes a ring
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
    ringSiteSettings: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    ringStop: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    ringDoorwayCount: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    postThreadRing: {
      findMany: jest.fn(async ({ where }: any) =>
        mockLocalDb.links.filter((l) => l.postId === where.postId && where.threadRingId.in.includes(l.threadRingId))
      ),
      createManyAndReturn: jest.fn(async ({ data }: any) => {
        const added = data.filter((row: any) => !mockLocalDb.links.some(link => link.postId === row.postId && link.threadRingId === row.threadRingId))
        mockLocalDb.links.push(...added)
        return added
      }),
    },
    async $transaction(ops: any) { return typeof ops === 'function' ? ops(this) : Promise.all(ops) },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(async (_sql, ids, postId) => {
      mockLocalDb.postRingIds.set(postId, { ...mockLocalDb.postRingIds.get(postId), ...JSON.parse(ids) })
    }),
    ringDelivery: {
      findMany: jest.fn(async () => []),
      upsert: jest.fn(async ({create}) => ({...create,revision: 1})),
      updateMany: jest.fn(async () => ({count: 1})),
    },
  },
}))

// One membership lifecycle threads through this whole file, in order.
let client: RingHubClient
let ringSlug: string
let actorDid: string

const POST_URI = 'https://threadstead-itest.invalid/posts/itest-post-1'
const POST_DIGEST = 'sha256:itest-digest-1'
// The post's title once its author has edited it (post submission block)
const EDITED_TITLE = 'Integration test post, edited'
// Owned by the main actor; forked in the 0.5 block, managed in the 0.8 block
// (the hub's fork quality gate allows one empty fork per actor).
const FORK_SLUG = 'itest-fork-nodesc'

beforeAll(() => {
  const rt = getRuntime()
  client = makeTestClient()
  ringSlug = rt.ringSlug
  actorDid = rt.testActorDid
})

/**
 * A harness actor as createAuthenticatedRingHubClient hands it out: the real
 * signed client, plus getRingAsMember, which there is getRing signed as them.
 */
function resident(as: 'main' | 'second'): RingHubClient {
  const signed = as === 'main' ? client : makeTestClient(as)
  return Object.assign(signed, { getRingAsMember: (slug: string) => signed.getRing(slug) })
}

describe('ring discovery', () => {
  test('listRings with search + sort finds the ring (the /api/search ring path)', async () => {
    // This is the EXACT call pages/api/search.ts makes for ThreadRing search —
    // in production it fails silently while the same query works unsigned.
    const result = await client.listRings({
      search: 'Integration',
      limit: 7,
      sort: 'members',
      order: 'desc',
    })
    expect(result.rings.some((r) => r.slug === ringSlug)).toBe(true)
  })

  test('getRing returns the seeded ring with the full descriptor shape', async () => {
    const ring = await client.getRing(ringSlug)
    expect(ring).not.toBeNull()
    expect(ring!.slug).toBe(ringSlug)
    expect(ring!.postPolicy).toBe('MEMBERS')
    expect(typeof ring!.memberCount).toBe('number')
    expect(typeof ring!.postCount).toBe('number')
  })

  test('getRing returns null for a missing ring', async () => {
    await expect(client.getRing('does-not-exist')).resolves.toBeNull()
  })
})

describe('anonymous ring listing (2026-10-17 outage)', () => {
  test('a signer the hub cannot resolve gets an auth error even on public listings', async () => {
    // Prod failure mode: "Unknown key: did:web:homepageagain.com#key-1". The
    // hub still answers 200 but flags X-RingHub-Auth-Error, which the client
    // raises — so signing an anonymous listing makes it depend on key health.
    await expect(makeTestClient('unresolvable').listRings({ limit: 5 })).rejects.toBeInstanceOf(RingHubAuthError)
  })

  test('the public client lists rings unsigned and ignores the expected auth header', async () => {
    const result = await makePublicTestClient().listRings({ sort: 'created', order: 'desc', limit: 20 })
    expect(result.rings.some((r) => r.slug === ringSlug)).toBe(true)
    // Unsigned, so no viewer membership can leak into a shared response.
    expect(result.rings.every((r: any) => r.currentUserMembership === undefined)).toBe(true)
  })
})

describe('membership lifecycle', () => {
  test('submitPost before joining is rejected (members-only ring)', async () => {
    await expect(
      client.submitPost(ringSlug, { uri: POST_URI, digest: POST_DIGEST })
    ).rejects.toMatchObject({ status: 403 })
  })

  test('joinRing returns the nested membership + badge shape', async () => {
    const result = await client.joinRing(ringSlug)
    expect(result.membership.status).toBe('ACTIVE')
    expect(result.membership.role).toBe('member')
    expect(result.membership.requiresApproval).toBe(false)
    // The hub nests the badge — the old flat `.badgeId` read was always
    // undefined on the wire. This pins the real shape.
    expect(result.badge).not.toBeNull()
    expect(typeof result.badge!.id).toBe('string')
    // The link is the credential id itself, and the hub serves it. It once
    // pointed at /badges/<credential id>, which no route answered.
    expect(result.badge!.url).toBe(result.badge!.id)
    expect(new URL(result.badge!.url).pathname).toMatch(/^\/trp\/badges\/[^/]+$/)
    const served = await fetch(result.badge!.url)
    expect(served.status).toBe(200)
    expect((await served.json()).badge.id).toBe(result.badge!.id)
  })

  test('the pre-2026-10 /badges/:id form redirects to the badge', async () => {
    const shortId = new URL((await client.getActorBadges(actorDid)).badges[0].badge.id as string).pathname.split('/').pop()
    const served = await fetch(`${getRuntime().hubUrl}/badges/${shortId}`)
    expect(served.redirected).toBe(true)
    expect(served.status).toBe(200)
  })

  test('getMyMemberships reflects the join', async () => {
    const result = await client.getMyMemberships({ status: 'ACTIVE' })
    const mine = result.memberships.find((m) => m.ringSlug === ringSlug)
    expect(mine).toBeDefined()
    expect(mine!.status).toBe('ACTIVE')
    expect(result.total).toBeGreaterThanOrEqual(1)
  })
})

// Pixel homes Phase 5: the street reads a resident's rings and a ring's
// members from the hub, unsigned, and never copies them.
describe('ring signposts on the street (lib/pixel-homes/street-rings, ring-walk)', () => {
  beforeEach(() => clearCache())

  test('a resident\'s public rings come from their badges, read unsigned', async () => {
    const rings = await publicRingsOf(makePublicTestClient(), actorDid)
    expect(rings).toContainEqual({ slug: ringSlug, name: expect.any(String) })
  })

  test('getRingMembers pages with limit and offset, and the walk reads every page', async () => {
    const pub = makePublicTestClient()
    const first = await pub.getRingMembers(ringSlug, { limit: 1, offset: 0 })
    expect(first.members).toHaveLength(1)
    expect(first.limit).toBe(1)
    expect(first.hasMore).toBe(first.total > 1)
    expect(typeof first.members[0].actorDid).toBe('string')

    const dids = await ringMemberDids(pub, ringSlug)
    expect(dids).toContain(actorDid)
    expect(dids!.length).toBe(first.total)
  })

  test('a ring the hub doesn\'t have has no members to walk (404 → null)', async () => {
    expect(await ringMemberDids(makePublicTestClient(), 'no-such-ring-itest')).toBeNull()
  })
})

describe('post submission (the `{}` regression)', () => {
  let postRefId: string

  test('submitPost returns a usable PostRef id — not a stripped {}', async () => {
    const result = await client.submitPost(ringSlug, {
      uri: POST_URI,
      digest: POST_DIGEST,
      metadata: { title: 'Integration test post', tags: ['itest'] },
    })
    // These exact reads are what pages/api/posts/create.ts depends on to save
    // the local→hub post-ID mapping. From 2025-08 to 2026-07 the hub returned
    // `{}` here and every one of these was silently undefined.
    expect(typeof result.id).toBe('string')
    expect(result.id.length).toBeGreaterThan(0)
    expect(result.status).toBe('ACCEPTED')
    expect(result.ringSlug).toBe(ringSlug)
    expect(result.uri).toBe(POST_URI)
    postRefId = result.id
  })

  test("its author re-submitting it is an edit: the same PostRef, with the new metadata (pages/api/posts/update.ts)", async () => {
    const edited = await client.submitPost(ringSlug, {
      uri: POST_URI,
      digest: POST_DIGEST,
      actorDid,
      metadata: { title: EDITED_TITLE, textPreview: 'Now with more words', tags: ['itest'] },
    })
    expect(edited).toMatchObject({ id: postRefId, status: 'ACCEPTED', actorDid })
    expect(edited.metadata).toMatchObject({ title: EDITED_TITLE, textPreview: 'Now with more words' })
    const inFeed = (await client.getRingFeed(ringSlug, { limit: 20 })).posts.filter((p) => p.uri === POST_URI)
    expect(inFeed).toHaveLength(1)
    expect(inFeed[0].metadata).toMatchObject({ title: EDITED_TITLE })
  })

  test("anyone else submitting the same post is rejected with 409, and it isn't changed", async () => {
    // The hub admin passes the members-only check, so this reaches the duplicate check.
    await expect(
      makeTestClient('admin').submitPost(ringSlug, { uri: POST_URI, digest: POST_DIGEST, metadata: { title: 'Hijacked' } })
    ).rejects.toMatchObject({ status: 409 })
    const post = (await client.getRingFeed(ringSlug, { limit: 20 })).posts.find((p) => p.uri === POST_URI)
    expect(post?.metadata).toMatchObject({ title: EDITED_TITLE })
  })

  test('the post appears in the ring feed', async () => {
    // Always with an option: with none, getRingFeed signs `/feed?` but fetch
    // sends `/feed`, and the hub now checks the signature on feed reads.
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    const post = feed.posts.find((p) => p.uri === POST_URI)
    expect(post).toBeDefined()
    expect(post!.status).toBe('ACCEPTED')
  })
})

describe('post author comes from the signature (submit actorDid)', () => {
  // The hub used to take the author from the request body, so any signer
  // could post as anyone. Now only a hub admin (this site's own DID, posting
  // for a resident) may name someone else as the author.
  const HOST = 'https://post-author-itest.invalid'
  const uri = (id: string) => `${HOST}/resident/itest/post/${id}`
  const postedRefIds: string[] = []

  afterAll(async () => {
    for (const id of postedRefIds) await client.curatePost(id, 'remove')
  })

  test('a member naming someone else as the author is refused', async () => {
    await expect(
      client.submitPost(ringSlug, { uri: uri('spoof'), digest: 'sha256:author-spoof', actorDid: getRuntime().secondActorDid })
    ).rejects.toMatchObject({ status: 403 })
  })

  test('naming themselves (what AuthenticatedRingHubClient sends) posts as them, and the refused try left nothing behind', async () => {
    // Same URI as the refused try: a 409 here would mean it was stored after all.
    const result = await client.submitPost(ringSlug, { uri: uri('spoof'), digest: 'sha256:author-spoof', actorDid })
    postedRefIds.push(result.id)
    expect(result.actorDid).toBe(actorDid)
    expect(result.submittedBy).toBe(actorDid)
  })

  test('the site, as hub admin, may post on behalf of a resident', async () => {
    const result = await makeTestClient('admin').submitPost(ringSlug, {
      uri: uri('on-behalf'),
      digest: 'sha256:author-on-behalf',
      actorDid,
    })
    postedRefIds.push(result.id)
    expect(result.actorDid).toBe(actorDid)
    expect(result.submittedBy).toBe(getRuntime().adminActorDid)
  })
})

describe('posting into rings from the composer (create.ts → postToRings)', () => {
  // A host the A3 orphan scan below ignores, so these refs can't skew it.
  const HOST = 'https://ring-posting-itest.invalid'
  const submission = (id: string) => ({
    uri: `${HOST}/resident/itest/post/${id}`,
    digest: `sha256:${id}`,
    metadata: { title: `Ring posting ${id}`, textPreview: 'hello', publishedAt: new Date().toISOString(), platform: 'blog' },
  })
  const postedRefIds: string[] = []

  afterAll(async () => {
    for (const id of postedRefIds) await client.curatePost(id, 'remove')
  })

  test('a member posts: the ring gets it, a ring they never joined is reported, not dropped', async () => {
    const results = await postToRings(client, [ringSlug, 'itest-never-joined'], {
      visibility: 'public',
      buildSubmission: () => submission('composer-1'),
    })
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ slug: ringSlug, status: 'posted' })
    expect(typeof results[0].hubPostId).toBe('string')
    expect(results[1]).toMatchObject({ slug: 'itest-never-joined', status: 'failed', reason: NOT_A_MEMBER_REASON })
    postedRefIds.push(results[0].hubPostId!)

    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    expect(feed.posts.find((p) => p.id === results[0].hubPostId)?.uri).toBe(`${HOST}/resident/itest/post/composer-1`)
  })

  test('a non-public post never reaches the hub', async () => {
    const results = await postToRings(client, [ringSlug], {
      visibility: 'friends',
      buildSubmission: () => submission('composer-friends-only'),
    })
    expect(results).toEqual([{ slug: ringSlug, name: ringSlug, status: 'failed', reason: PUBLIC_ONLY_REASON }])
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    expect(feed.posts.some((p) => p.uri.endsWith('/composer-friends-only'))).toBe(false)
  })

  test('the hub refuses a non-member, and the reason says so', async () => {
    // Skipping our own membership check sends it anyway, so the hub decides.
    const [result] = await postToRings(makeTestClient('second'), [ringSlug], {
      visibility: 'public',
      buildSubmission: () => submission('composer-stranger'),
      skipMembershipCheck: true,
    })
    expect(result).toMatchObject({ status: 'failed', reason: NOT_A_MEMBER_REASON })
  })

  test('a malformed post URI (local .env with a stray `;`, 2026-10-17) comes back with the hub reason', async () => {
    const [result] = await postToRings(client, [ringSlug], {
      visibility: 'public',
      buildSubmission: () => ({ ...submission('composer-bad-uri'), uri: '"http://localhost:3000";/resident/itest/post/x' }),
    })
    expect(result.status).toBe('failed')
    expect(result.reason).toContain('must match format "uri"')
  })

  test('an unreachable hub fails every ring with a reason instead of throwing', async () => {
    const rt = getRuntime()
    const offline = new RingHubClient({
      baseUrl: 'http://127.0.0.1:9',
      instanceDID: rt.testActorDid,
      privateKeyBase64Url: rt.privateKeyBase64Url,
      publicKeyMultibase: rt.publicKeyMultibase,
    })
    const results = await postToRings(offline, [ringSlug], { visibility: 'public', buildSubmission: () => submission('composer-offline') })
    expect(results).toEqual([
      { slug: ringSlug, name: ringSlug, status: 'failed', reason: "Ring Hub didn't respond. Try again later." },
    ])
  })
})

describe('sending an existing post to a ring it missed (POST /api/posts/rings → sendPostToRings)', () => {
  // Signed as the second actor, who isn't in the ring yet: the post misses it,
  // they join, "Try again" lands it, and a second retry changes nothing.
  const post = {
    id: 'retry-1',
    title: 'A post that missed its ring',
    bodyText: 'second try',
    bodyHtml: null,
    bodyMarkdown: null,
    visibility: 'public',
    isSpoiler: false,
    contentWarning: null,
    metadata: null,
    publishedAt: new Date('2026-10-17T12:00:00Z'),
  }
  const send = () =>
    sendPostToRings({ post, authorHandle: 'itest2@threadstead-itest.invalid', userId: 'second', ringSlugs: [ringSlug] })
  let second: RingHubClient
  let hubPostId: string

  beforeAll(() => {
    second = makeTestClient('second')
    const { db } = jest.requireMock('@/lib/config/database/connection')
    db.post.findUnique.mockResolvedValue({ ...post, authorId: 'second' })
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation((userId: 'main' | 'second') =>
      userId === 'main' ? client : makeTestClient(userId)
    )
  })

  afterAll(async () => {
    await second.leaveRing(ringSlug).catch(() => {})
  })

  test('not a member yet: the ring is reported as missed and nothing is mirrored', async () => {
    expect(await send()).toEqual([{ slug: ringSlug, name: ringSlug, status: 'failed', reason: NOT_A_MEMBER_REASON }])
    expect(mockLocalDb.postRingIds.get(post.id)).toBeUndefined()
    expect(mockLocalDb.links).toEqual([])
  })

  test('after joining, trying again posts it and writes both mirrors', async () => {
    await second.joinRing(ringSlug)
    const [result] = await send()
    expect(result).toMatchObject({ slug: ringSlug, status: 'posted' })
    hubPostId = result.hubPostId!
    expect(typeof hubPostId).toBe('string')

    expect(mockLocalDb.postRingIds.get(post.id)).toEqual({ [ringSlug]: hubPostId })
    expect(mockLocalDb.links).toEqual([expect.objectContaining({ postId: post.id, threadRingId: `local-${ringSlug}` })])

    // The ring feed shows it with the metadata built from the post.
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    const ref = feed.posts.find((p) => p.id === hubPostId)
    expect(ref?.uri).toMatch(/\/resident\/itest2\/post\/retry-1$/)
    expect(ref?.metadata).toMatchObject({ title: post.title, publishedAt: '2026-10-17T12:00:00.000Z' })
  })

  test('trying again once it is in the ring returns the same PostRef and adds nothing', async () => {
    expect(await send()).toEqual([
      expect.objectContaining({ slug: ringSlug, status: 'posted', hubPostId }),
    ])
    expect(mockLocalDb.links).toHaveLength(1)
  })

  test('once taken out of the ring, it can\'t be sent back, and the reason says so', async () => {
    await second.curatePost(hubPostId, 'remove')
    expect(await send()).toEqual([
      expect.objectContaining({ slug: ringSlug, status: 'failed', reason: REMOVED_BEFORE_REASON }),
    ])
  })
})

describe('aggregated feeds + memberships (audit 0.5: stripped metadata, null → "")', () => {
  // Same metadata pages/api/threadrings/[slug]/fork.ts submits to the parent ring.
  const FORK_NOTE_URI = 'threadring://threadstead-itest.invalid/rings/itest-fork-note'
  const forkNoteMetadata = {
    type: 'fork_notification',
    title: 'A new ring forked from this one',
    forkedRing: { id: 'itest-fork-id', slug: 'itest-forked', name: 'Forked Ring', description: null },
  }

  test('submitPost keeps metadata keys outside the declared whitelist', async () => {
    const result = await client.submitPost(ringSlug, {
      uri: FORK_NOTE_URI,
      digest: 'sha256:itest-fork-note',
      metadata: forkNoteMetadata,
    })
    expect(result.metadata).toMatchObject(forkNoteMetadata)
  })

  test('getMyFeed returns full post metadata, not {}', async () => {
    const feed = await client.getMyFeed({ limit: 50 })
    const post = feed.posts.find((p) => p.uri === POST_URI)
    expect(post?.metadata).toMatchObject({ title: EDITED_TITLE, tags: ['itest'] })

    const note = feed.posts.find((p) => p.uri === FORK_NOTE_URI)
    expect(note?.isNotification).toBe(true)
    expect(note?.notificationType).toBe('fork_notification')
    // RingHubFeed.tsx renders fork notifications only when BOTH agree.
    expect(note?.metadata).toMatchObject(forkNoteMetadata)
  })

  test('getTrendingFeed returns full post metadata, not {}', async () => {
    const feed = await client.getTrendingFeed({ timeWindow: 'hour', limit: 50 })
    const post = feed.posts.find((p) => p.uri === POST_URI)
    expect(post?.metadata).toMatchObject({ title: EDITED_TITLE })
    expect(feed.posts.find((p) => p.uri === FORK_NOTE_URI)?.metadata).toMatchObject(forkNoteMetadata)
  })

  test('includeNotifications=false leaves out fork notices, not ordinary posts', async () => {
    // The client never sends false (ringhub-client.ts): this hub's filter
    // dropped every post whose metadata had no `type`, which is most of them
    const feed = await (client as any).get('/trp/trending/feed?timeWindow=hour&limit=50&includeNotifications=false')
    const uris = (feed.posts as Array<{ uri: string }>).map((p) => p.uri)
    expect(uris).toContain(POST_URI)
    expect(uris).not.toContain(FORK_NOTE_URI)
  })

  test('getMyMemberships sends real values and null — never "" for missing ones', async () => {
    // A ring with no description, owned by the test actor (rings are created
    // by forking the spool, as ringhub-user-operations.createRing does).
    await client.forkRing('spool', { name: 'Fork Without Description', slug: FORK_SLUG })

    const result = await client.getMyMemberships({ status: 'ACTIVE' })
    const joined = result.memberships.find((m) => m.ringSlug === ringSlug)
    expect(joined?.ringDescription).toBe('Ring used by the federation integration suite')
    expect(joined?.role).toBe('member')
    expect(typeof joined?.badgeId).toBe('string')
    expect(joined?.badgeId).not.toBe('')
    expect(Number.isNaN(Date.parse(joined!.joinedAt!))).toBe(false)

    const owned = result.memberships.find((m) => m.ringSlug === FORK_SLUG)
    expect(owned?.role).toBe('owner')
    // fast-json-stringify coerces null to "" unless the field is nullable.
    expect(owned?.ringDescription).toBeNull()
  })
})

describe('owner member management (audit 0.8)', () => {
  let second: RingHubClient
  let secondDid: string

  beforeAll(() => {
    second = makeTestClient('second')
    secondDid = getRuntime().secondActorDid
  })

  test('a non-member cannot change roles (why server-DID-signed calls failed)', async () => {
    // pages/api/threadrings/[slug]/members/[userId].ts used to sign as the
    // server DID, which is not a member of user-owned rings.
    await expect(second.updateMemberRole(FORK_SLUG, actorDid, 'member')).rejects.toMatchObject({ status: 403 })
  })

  test('the owner can promote a member to moderator on an API-created ring', async () => {
    await second.joinRing(FORK_SLUG)
    // Rings from /trp/fork used to get only owner + member → 400 "Role not found".
    const result = await client.updateMemberRole(FORK_SLUG, secondDid, 'moderator')
    expect(result.member.role).toBe('moderator')

    const memberships = await second.getMyMemberships({ status: 'ACTIVE' })
    expect(memberships.memberships.find((m) => m.ringSlug === FORK_SLUG)?.role).toBe('moderator')
  })

  test('a moderator cannot assign roles (moderator lacks manage_members)', async () => {
    await expect(second.updateMemberRole(FORK_SLUG, actorDid, 'member')).rejects.toMatchObject({ status: 403 })
  })

  test('a moderator removes a plain member, but not the owner', async () => {
    const admin = makeTestClient('admin') // here just a plain member
    await admin.joinRing(FORK_SLUG)
    const removed = await second.removeMember(FORK_SLUG, getRuntime().adminActorDid)
    expect(removed.success).toBe(true)
    expect((await admin.getMyMemberships({ status: 'ACTIVE' })).memberships.find((m) => m.ringSlug === FORK_SLUG)).toBeUndefined()

    await expect(second.removeMember(FORK_SLUG, actorDid)).rejects.toMatchObject({ status: 403 })
  })

  test("a moderator's invite brings a removed member back (Manage › People)", async () => {
    const admin = makeTestClient('admin')
    await expect(admin.joinRing(FORK_SLUG)).rejects.toMatchObject({ status: 403 })
    await second.inviteMember(FORK_SLUG, getRuntime().adminActorDid)
    // Fail the reactivation after consuming the invitation. The same invite
    // must be usable on retry, with no second invite from a moderator.
    const hubSql = (sql: string) =>
      execSync(`psql "${getRuntime().databaseUrl}" -v ON_ERROR_STOP=1 -q`, { input: sql, stdio: ['pipe', 'pipe', 'pipe'] })
    hubSql(`ALTER TABLE "Membership" ADD CONSTRAINT fail_reactivation CHECK
      ("actorDid" <> '${getRuntime().adminActorDid}' OR status <> 'ACTIVE') NOT VALID`)
    try {
      await expect(admin.joinRing(FORK_SLUG)).rejects.toMatchObject({ status: 500 })
    } finally {
      hubSql('ALTER TABLE "Membership" DROP CONSTRAINT fail_reactivation')
    }
    expect((await admin.joinRing(FORK_SLUG)).membership.status).toBe('ACTIVE')
    await admin.leaveRing(FORK_SLUG)
  })

  test('the owner can demote and then remove a member', async () => {
    const demoted = await client.updateMemberRole(FORK_SLUG, secondDid, 'member')
    expect(demoted.member.role).toBe('member')

    const removed = await client.removeMember(FORK_SLUG, secondDid)
    expect(removed.success).toBe(true)
    const memberships = await second.getMyMemberships({ status: 'ACTIVE' })
    expect(memberships.memberships.find((m) => m.ringSlug === FORK_SLUG)).toBeUndefined()
  })

  test('a removed member cannot rejoin the open ring on their own', async () => {
    await expect(second.joinRing(FORK_SLUG)).rejects.toMatchObject({ status: 403, data: { error: 'Removed' } })
  })

  test('an invite brings them back, and after that leaving and rejoining is free', async () => {
    await client.inviteMember(FORK_SLUG, secondDid)
    expect((await second.joinRing(FORK_SLUG)).membership.status).toBe('ACTIVE')

    await second.leaveRing(FORK_SLUG)
    const rejoined = await second.joinRing(FORK_SLUG)
    expect(rejoined.membership.status).toBe('ACTIVE')
    // A rejoin's badge is stored too (it once 404'd: one badge row per membership)
    expect((await fetch(rejoined.badge!.url)).status).toBe(200)
  })
})

describe('signed reads with no options (9b3fbfe)', () => {
  // The client signed `/feed?` but fetched `/feed`, so a bare signed read
  // failed its signature check once the hub started checking feed callers.
  test('a signed feed read with no options passes the signature check', async () => {
    const feed = await client.getRingFeed(ringSlug)
    expect(Array.isArray(feed.posts)).toBe(true)
  })
})

describe('a host moderates their own post (POST /trp/curate)', () => {
  // The main actor owns FORK_SLUG and is a plain member of ringSlug. The
  // author branch used to run first, so a host couldn't pin their own post
  // (403), and removing it took it out of every ring.
  const OWN_URI = 'https://threadstead-itest.invalid/posts/itest-host-own'
  const refIn = async (slug: string) =>
    (await client.getRingFeed(slug, { limit: 100 })).posts.find((p) => p.uri === OWN_URI)

  test('pins it, and removes it from that ring only', async () => {
    const inFork = (await client.submitPost(FORK_SLUG, { uri: OWN_URI, digest: 'sha256:host-own' })).id!
    await client.submitPost(ringSlug, { uri: OWN_URI, digest: 'sha256:host-own' })

    await client.curatePost(inFork, 'pin')
    clearCache()
    expect((await refIn(FORK_SLUG))?.pinned).toBe(true)

    await client.curatePost(inFork, 'remove')
    clearCache()
    expect(await refIn(FORK_SLUG)).toBeUndefined()
    // Where they're only a member, it's still theirs to take out (everywhere)
    const elsewhere = await refIn(ringSlug)
    expect(elsewhere).toBeDefined()
    await client.curatePost(elsewhere!.id!, 'remove')
  })
})

describe('a ring owner updates its badge (badge manager → PUT /trp/rings/:slug/badge)', () => {
  const ownersBadge = async () =>
    (await client.getActorBadges(actorDid)).badges.find((b) => b.ring.slug === FORK_SLUG)!.badge as any
  let before: { id: string; issuanceDate: string }

  beforeAll(async () => {
    before = await ownersBadge()
  })

  test('the new images are stored, and the ring reads them back', async () => {
    // The exact body pages/tr/[slug]/badge-manager.tsx sends through /api/threadrings/[slug]/update-badge
    const result = await client.updateRingBadge(FORK_SLUG, {
      badgeImageUrl: 'https://cdn.example/media/u1/1_medium.png',
      badgeImageHighResUrl: 'https://cdn.example/media/u1/1_full.png',
      updateExistingBadges: true,
    })
    expect(result.success).toBe(true)
    clearCache()
    const ring = await client.getRing(FORK_SLUG)
    expect(ring?.badgeImageUrl).toBe('https://cdn.example/media/u1/1_medium.png')
    expect(ring?.badgeImageHighResUrl).toBe('https://cdn.example/media/u1/1_full.png')
  })

  test("the re-signed badge keeps its id and issue date, and its own link serves it", async () => {
    const after = await ownersBadge()
    expect(after.credentialSubject.achievement.image).toBe('https://cdn.example/media/u1/1_medium.png')
    expect(after.id).toBe(before.id)
    expect(after.issuanceDate).toBe(before.issuanceDate)

    const served = await fetch(after.id)
    expect(served.status).toBe(200)
    expect((await served.json()).badge).toMatchObject({
      id: before.id,
      credentialSubject: { achievement: { image: 'https://cdn.example/media/u1/1_medium.png' } },
    })
  })
})

describe('ring settings: theme colour and clearing fields (PUT /trp/rings/:slug)', () => {
  // FORK_SLUG is the main actor's, made through /trp/fork in the 0.5 block.
  const read = async () => {
    clearCache()
    return (await client.getRing(FORK_SLUG))!
  }

  test('a theme colour is #rgb or #rrggbb, nothing else, on update and create', async () => {
    for (const themeColor of ['red} nav{display:none', 'thread-pine', '#12345', 'url(//tracker)']) {
      await expect(client.updateRing(FORK_SLUG, { themeColor })).rejects.toMatchObject({ status: 400 })
      await expect((client as any).post('/trp/rings', { name: 'Bad colour', themeColor })).rejects.toMatchObject({ status: 400 })
    }
    for (const themeColor of ['#abc', '#A1b2C3']) {
      expect((await client.updateRing(FORK_SLUG, { themeColor })).themeColor).toBe(themeColor)
    }
  })

  test('null clears description, host note, banner and theme colour; leaving a field out keeps it', async () => {
    await client.updateRing(FORK_SLUG, {
      description: 'A ring to clear',
      curatorNote: 'House rules',
      bannerUrl: 'https://cdn.example/banner.png',
      themeColor: '#336699',
    })
    await client.updateRing(FORK_SLUG, { name: (await read()).name })
    expect(await read()).toMatchObject({ description: 'A ring to clear', curatorNote: 'House rules', themeColor: '#336699' })

    await client.updateRing(FORK_SLUG, { description: null, curatorNote: null, bannerUrl: null, themeColor: null } as any)
    expect(await read()).toMatchObject({ description: null, curatorNote: null, bannerUrl: null, themeColor: null })
  })

  test("new metadata doesn't wipe a fork's lineage", async () => {
    const before = ((await read()).metadata ?? {}) as Record<string, unknown>
    expect(before.forkedFrom).toBeTruthy()
    await client.updateRing(FORK_SLUG, { metadata: { mood: 'cosy', forkedFrom: 'elsewhere' } } as any)
    expect((await read()).metadata).toEqual({ mood: 'cosy', forkedFrom: before.forkedFrom, forkedAt: before.forkedAt })
  })
})

describe('orphaned PostRefs reconcile (A3)', () => {
  // URIs on a host the scan treats as "this instance"; the local DB is
  // stubbed by existingPostIds. Everything hub-side is real.
  const OUR_HOST = 'https://threadstead-itest.invalid'
  const isOurUri = (uri: string) => uri.startsWith(OUR_HOST)
  const LIVE_URI = `${OUR_HOST}/resident/itest/post/a3-live`
  const ORPHAN_URI = `${OUR_HOST}/resident/itest/post/a3-gone`
  const FOREIGN_ORPHAN_URI = `${OUR_HOST}/resident/someone/post/a3-gone-foreign`
  const existingPostIds = async (ids: string[]) => new Set(ids.filter((id) => id === 'a3-live'))
  const scan = () =>
    scanForOrphanPostRefs({ hub: client, ringSlugs: [ringSlug, FORK_SLUG], existingPostIds, isOurUri })
  let second: RingHubClient

  beforeAll(async () => {
    second = makeTestClient('second')
    await client.submitPost(ringSlug, { uri: LIVE_URI, digest: 'sha256:a3-live' })
    // The same deleted post in two rings: one author call must remove both.
    await client.submitPost(ringSlug, { uri: ORPHAN_URI, digest: 'sha256:a3-gone' })
    await client.submitPost(FORK_SLUG, { uri: ORPHAN_URI, digest: 'sha256:a3-gone' })
    // Authored by an actor with no key "here" (deleted account) in a ring the main actor owns.
    await second.submitPost(FORK_SLUG, { uri: FOREIGN_ORPHAN_URI, digest: 'sha256:a3-foreign' })
  })

  test('the scan finds exactly the refs whose local post is gone', async () => {
    const result = await scan()
    expect(result.ringsFailed).toEqual([])
    expect(result.orphans.map((o) => [o.ringSlug, o.postId]).sort()).toEqual([
      [FORK_SLUG, 'a3-gone'],
      [FORK_SLUG, 'a3-gone-foreign'],
      [ringSlug, 'a3-gone'],
    ].sort())
  })

  test('--apply: author removal clears every ring; owner fallback clears the rest; the live post stays', async () => {
    const { orphans } = await scan()
    const ringOwners = new Map([[FORK_SLUG, actorDid]])
    const plan = await planOrphanRemoval(orphans, {
      localUsersByDid: async (dids) => new Map(dids.filter((d) => d === actorDid).map((d) => [d, 'main'])),
      ringOwners,
      ownerFallback: true,
    })
    expect(plan.filter((p) => p.signer?.kind === 'author')).toHaveLength(1)
    expect(plan.filter((p) => p.coveredBy)).toHaveLength(1)
    expect(plan.filter((p) => p.signer?.kind === 'owner').map((p) => p.orphan.postId)).toEqual(['a3-gone-foreign'])

    const outcomes = await executeOrphanRemoval(plan, { curateAs: () => client })
    expect(outcomes.every((o) => o.ok)).toBe(true)
    expect(outcomes.map((o) => o.totalRemoved).sort()).toEqual([1, 2])

    const after = await scan()
    expect(after.orphans).toEqual([])
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    expect(feed.posts.find((p) => p.uri === LIVE_URI)).toBeDefined()
  })
})

describe('post deletion removes hub PostRefs (admin delete-post)', () => {
  // pages/api/admin/delete-post.ts used to curate with the LOCAL post id signed
  // as the server DID. Both routes now share removePostFromRingHub.
  const STORED_POST_ID = 'del-stored'
  const LEGACY_POST_ID = 'del-legacy'
  const storedUri = buildPostUri('itest', STORED_POST_ID)
  const legacyUri = buildPostUri('itest', LEGACY_POST_ID)
  let storedRefId: string
  let second: RingHubClient

  const asPost = (id: string, threadRingPostIds: Record<string, string> | null, slugs: string[]) => ({
    id,
    authorId: 'main',
    author: { primaryHandle: 'itest@threadstead-itest.invalid' },
    threadRingPostIds,
    threadRings: slugs.map((slug) => ({ threadRing: { slug } })),
  })

  beforeAll(async () => {
    second = makeTestClient('second')
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation((userId: 'main' | 'second') =>
      userId === 'main' ? client : makeTestClient(userId)
    )
    // The same post in two rings, as create.ts submits it (signed as the author).
    storedRefId = (await client.submitPost(ringSlug, { uri: storedUri, digest: 'sha256:del-stored' })).id
    await client.submitPost(FORK_SLUG, { uri: storedUri, digest: 'sha256:del-stored' })
    // A post from before threadRingPostIds existed: found only by its URI.
    await client.submitPost(ringSlug, { uri: legacyUri, digest: 'sha256:del-legacy' })
  })

  test('the old call shape could never work: a local post id 404s, a non-author signer 403s', async () => {
    await expect(client.curatePost(STORED_POST_ID, 'remove')).rejects.toMatchObject({ status: 404 })
    await expect(second.curatePost(storedRefId, 'remove')).rejects.toMatchObject({ status: 403 })
  })

  test('one author-signed removal by the stored PostRef id clears every ring', async () => {
    const curate = jest.spyOn(client, 'curatePost')
    try {
      const result = await removePostFromRingHub(
        asPost(STORED_POST_ID, { [ringSlug]: storedRefId }, [ringSlug, FORK_SLUG]),
        'Post deleted by admin: itest'
      )
      expect(result.synced).toBe(true)
      expect(result.affectedRings.sort()).toEqual([FORK_SLUG, ringSlug].sort())
      expect(curate).toHaveBeenCalledTimes(1)
    } finally {
      curate.mockRestore()
    }

    for (const slug of [ringSlug, FORK_SLUG]) {
      const feed = await client.getRingFeed(slug, { limit: 100 })
      expect(feed.posts.find((p) => p.uri === storedUri)).toBeUndefined()
    }
  })

  test('without a stored id, the canonical URI in the ring feed is matched and removed', async () => {
    const result = await removePostFromRingHub(asPost(LEGACY_POST_ID, null, [ringSlug]), 'itest')
    expect(result).toEqual({ synced: true, affectedRings: [ringSlug] })
    const feed = await client.getRingFeed(ringSlug, { limit: 100 })
    expect(feed.posts.find((p) => p.uri === legacyUri)).toBeUndefined()
  })
})

describe('deleting an account takes its ring posts off the hub (S-2)', () => {
  // lib/domain/users/account-removal.ts against the real hub. 'second' is the
  // account being deleted; the main actor owns FORK_SLUG. The local DB is the
  // in-memory stub above: which posts the account has, and whose keys exist.
  const { db: localDb } = jest.requireMock('@/lib/config/database/connection')
  const asPost = (id: string, rings: Record<string, string | null>) => ({
    id,
    authorId: 'second',
    author: { primaryHandle: 'spam@threadstead-itest.invalid' },
    threadRingPostIds: Object.fromEntries(Object.entries(rings).filter(([, ref]) => ref)),
    threadRings: Object.keys(rings).map((slug) => ({ threadRing: { slug } })),
  })
  const uri = (id: string) => buildPostUri('spam', id)
  const inFeed = async (slug: string, postUri: string) =>
    !!(await client.getRingFeed(slug, { limit: 100 })).posts.find((p) => p.uri === postUri)
  let second: RingHubClient

  beforeAll(() => {
    makePublicTestClient() // points the app's public client at the harness hub
    second = makeTestClient('second')
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation(resident)
  })

  test('with the key still here: removed as the author', async () => {
    await second.joinRing(ringSlug).catch(() => {}) // may still be a member from an earlier block
    const stored = (await second.submitPost(ringSlug, { uri: uri('u-stored'), digest: 'sha256:u-stored' })).id
    await second.submitPost(ringSlug, { uri: uri('u-legacy'), digest: 'sha256:u-legacy' })
    localDb.post.findMany.mockResolvedValueOnce([asPost('u-stored', { [ringSlug]: stored }), asPost('u-legacy', { [ringSlug]: null })])
    localDb.userDID.findUnique.mockImplementation(async ({ where }: any) => (where.userId === 'second' ? { userId: 'second' } : null))

    const result = await removeUserPostsFromRingHub('second', 'Account removed by an admin: itest')

    expect(result.failed).toEqual([])
    expect(result.removals.map((r) => [r.postId, r.outcome, r.signer])).toEqual([
      ['u-stored', 'removed', 'author'],
      ['u-legacy', 'removed', 'author'],
    ])
    expect(await inFeed(ringSlug, uri('u-stored'))).toBe(false)
    expect(await inFeed(ringSlug, uri('u-legacy'))).toBe(false)
  })

  test('a lost acknowledgement is withdrawn before deleting the author key', async () => {
    const target = uri('lost-reply')
    await second.submitPost(ringSlug, { uri: target, digest: 'sha256:lost' })
    localDb.ringDelivery.findMany.mockResolvedValueOnce([{ uri: target, postId: 'lost-reply', slug: ringSlug, revision: 1 }])
    localDb.userDID.findUnique.mockResolvedValue({ userId: 'second' })
    const result = await removeUserPostsFromRingHub('second', 'itest')
    expect(result.failed).toEqual([])
    expect(await inFeed(ringSlug, target)).toBe(false)
  })

  test('with the key gone: removed by the ring owner instead', async () => {
    const ref = (await second.submitPost(FORK_SLUG, { uri: uri('u-nokey'), digest: 'sha256:u-nokey' })).id
    expect(await inFeed(FORK_SLUG, uri('u-nokey'))).toBe(true)
    localDb.post.findMany.mockResolvedValueOnce([asPost('u-nokey', { [FORK_SLUG]: ref })])
    // 'second' has no key; the owner (main actor) does
    localDb.userDID.findUnique.mockImplementation(async ({ where }: any) => (where.did === actorDid ? { userId: 'main' } : null))

    const result = await removeUserPostsFromRingHub('second', 'Account removed by an admin: itest')

    expect(result.hadKey).toBe(false)
    expect(result.removals).toEqual([{ postId: 'u-nokey', ringSlug: FORK_SLUG, outcome: 'removed', signer: 'owner' }])
    expect(await inFeed(FORK_SLUG, uri('u-nokey'))).toBe(false)
  })

  test('a post the hub no longer serves is reported, not failed', async () => {
    localDb.post.findMany.mockResolvedValueOnce([asPost('u-stored', { [ringSlug]: null })])
    localDb.userDID.findUnique.mockImplementation(async () => ({ userId: 'second' }))
    const result = await removeUserPostsFromRingHub('second', 'itest')
    expect(result.removals).toEqual([{ postId: 'u-stored', ringSlug, outcome: 'not_on_hub' }])
  })

  // The account's ring memberships: listed and left as the account, so the
  // hub's ACTIVE membership count (memberCount) drops.
  const SECOND_RING = 'itest-second-owned'
  const keys = (did: string) => async ({ where }: any) =>
    where.userId === 'second' ? { userId: 'second', did } : where.did === actorDid ? { userId: 'main' } : null
  const memberCount = async (slug: string) => {
    clearCache()
    return (await client.getRing(slug))?.memberCount
  }

  test('lists the rings it is in, as the account, with its role', async () => {
    await second.joinRing(ringSlug).catch(() => {}) // still a member from the tests above
    await second.forkRing('spool', { name: 'Second Owned', slug: SECOND_RING })
    await client.joinRing(SECOND_RING)
    localDb.userDID.findUnique.mockImplementation(keys(getRuntime().secondActorDid))

    const rings = await listUserRingMemberships('second')

    expect(rings.error).toBeUndefined()
    const bySlug = Object.fromEntries(rings.memberships.map((m) => [m.ringSlug, m.role]))
    expect(bySlug[ringSlug]).toBe('member')
    expect(bySlug[SECOND_RING]).toBe('owner')
    expect(ownedRings(rings.memberships).map((m) => m.ringSlug)).toEqual([SECOND_RING])
  })

  test('leaves a ring as the member, and the hub stops counting it', async () => {
    localDb.userDID.findUnique.mockImplementation(keys(getRuntime().secondActorDid))
    const before = await memberCount(ringSlug)

    const leaves = await leaveUserRingsOnHub('second', [{ ringSlug, ringName: 'x', role: 'member', status: 'ACTIVE' }])

    expect(leaves).toEqual([{ ringSlug, outcome: 'left', signer: 'member' }])
    expect(await memberCount(ringSlug)).toBe(before! - 1)
    const after = await second.getMyMemberships({ status: 'ACTIVE', limit: 100 })
    expect(after.memberships.find((m) => m.ringSlug === ringSlug)).toBeUndefined()
    // Leaving again: the hub has nothing to end
    expect(await leaveUserRingsOnHub('second', [{ ringSlug, ringName: 'x', role: 'member', status: 'ACTIVE' }])).toEqual([
      { ringSlug, outcome: 'not_member' },
    ])
  })

  test("an owned ring with other members can't be left: still_owner, and it isn't deleted", async () => {
    localDb.userDID.findUnique.mockImplementation(keys(getRuntime().secondActorDid))
    const owned = { ringSlug: SECOND_RING, ringName: 'Second Owned', role: 'owner', status: 'ACTIVE' }

    expect((await sharedOwnedRings('second', [owned])).map((r) => r.ringSlug)).toEqual([SECOND_RING])
    const [kept] = await leaveUserRingsOnHub('second', [owned])
    expect(kept).toMatchObject({ ringSlug: SECOND_RING, outcome: 'still_owner' })
    expect(kept.error).toContain('400')
    expect(await memberCount(SECOND_RING)).toBe(2)
  })

  test('once it is the only member, its ring is deleted on the hub (DELETE /trp/rings/:slug, 204) and forgotten here', async () => {
    localDb.userDID.findUnique.mockImplementation(keys(getRuntime().secondActorDid))
    const owned = { ringSlug: SECOND_RING, ringName: 'Second Owned', role: 'owner', status: 'ACTIVE' }
    await client.leaveRing(SECOND_RING)
    expect(await sharedOwnedRings('second', [owned])).toEqual([])
    localDb.threadRing.deleteMany.mockClear()

    expect(await leaveUserRingsOnHub('second', [owned])).toEqual([{ ringSlug: SECOND_RING, outcome: 'deleted' }])

    clearCache()
    expect(await client.getRing(SECOND_RING)).toBeNull()
    expect(localDb.threadRing.deleteMany).toHaveBeenCalledWith({ where: { slug: SECOND_RING } })
    const after = await second.getMyMemberships({ status: 'ACTIVE', limit: 100 })
    expect(after.memberships.find((m) => m.ringSlug === SECOND_RING)).toBeUndefined()
    // Run again (a retry with a stale list): the hub has nothing left to end
    expect(await leaveUserRingsOnHub('second', [owned])).toEqual([{ ringSlug: SECOND_RING, outcome: 'not_member' }])
  })

  test("when the account's own leave fails, the ring owner removes it by DID", async () => {
    const secondDid = getRuntime().secondActorDid
    await second.joinRing(FORK_SLUG).catch(() => {})
    localDb.userDID.findUnique.mockImplementation(keys(secondDid))
    // The account's signature no longer verifies on the hub
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation((userId: string) =>
      userId === 'main' ? client : makeTestClient('unresolvable')
    )
    const before = await memberCount(FORK_SLUG)

    try {
      const leaves = await leaveUserRingsOnHub('second', [{ ringSlug: FORK_SLUG, ringName: 'x', role: 'member', status: 'ACTIVE' }])
      expect(leaves).toEqual([{ ringSlug: FORK_SLUG, outcome: 'left', signer: 'owner' }])
    } finally {
      ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation(resident)
    }
    expect(await memberCount(FORK_SLUG)).toBe(before! - 1)
    const after = await second.getMyMemberships({ status: 'ACTIVE', limit: 100 })
    expect(after.memberships.find((m) => m.ringSlug === FORK_SLUG)).toBeUndefined()
  })
})

describe('deleting a ring only its owner is in (DELETE /trp/rings/:slug)', () => {
  // 'second' owns SOLO and is leaving; the main actor owns CHILD, a fork of
  // it. The rings go straight into the hub's database with the hub's own
  // owner permissions (the fork rate limit allows one per actor, used above);
  // everything after that is the real API.
  const { db: localDb } = jest.requireMock('@/lib/config/database/connection')
  const SOLO = 'itest-solo-private'
  const CHILD = 'itest-solo-child'
  const OWNER_PERMISSIONS = JSON.stringify(['manage_ring', 'manage_members', 'manage_roles', 'moderate_posts', 'update_ring_info', 'delete_ring'])
  const hubSql = (sql: string) =>
    execSync(`psql "${getRuntime().databaseUrl}" -v ON_ERROR_STOP=1 -q -t -A`, { input: sql, stdio: ['pipe', 'pipe', 'pipe'] })
      .toString()
      .trim()
  const owned = { ringSlug: SOLO, ringName: 'Solo', role: 'owner', status: 'ACTIVE' }
  let second: RingHubClient
  let secondDid: string

  const makeRing = (slug: string, ownerDid: string, parentSql: string, visibility: string) =>
    hubSql(`INSERT INTO "Ring" (id, slug, name, visibility, "joinPolicy", "ownerDid", "parentId", "updatedAt")
        VALUES (gen_random_uuid()::text, '${slug}', '${slug}', '${visibility}', 'OPEN', '${ownerDid}', ${parentSql}, now());
      INSERT INTO "RingRole" (id, "ringId", name, permissions)
        SELECT gen_random_uuid()::text, r.id, 'owner', '${OWNER_PERMISSIONS}'::jsonb FROM "Ring" r WHERE r.slug = '${slug}';
      INSERT INTO "RingRole" (id, "ringId", name, permissions)
        SELECT gen_random_uuid()::text, r.id, 'member', '["submit_posts", "view_content"]'::jsonb FROM "Ring" r WHERE r.slug = '${slug}';
      INSERT INTO "Membership" (id, "ringId", "actorDid", "roleId", status, "joinedAt", "updatedAt")
        SELECT gen_random_uuid()::text, r.id, '${ownerDid}', rr.id, 'ACTIVE', now(), now()
        FROM "Ring" r JOIN "RingRole" rr ON rr."ringId" = r.id AND rr.name = 'owner' WHERE r.slug = '${slug}';`)
  const join = (slug: string, did: string, status: 'ACTIVE' | 'PENDING') =>
    hubSql(`INSERT INTO "Membership" (id, "ringId", "actorDid", "roleId", status, "joinedAt", "updatedAt")
      SELECT gen_random_uuid()::text, r.id, '${did}', rr.id, '${status}', now(), now()
      FROM "Ring" r JOIN "RingRole" rr ON rr."ringId" = r.id AND rr.name = 'member' WHERE r.slug = '${slug}';`)
  const parentSlugOf = (slug: string) =>
    hubSql(`SELECT p.slug FROM "Ring" r LEFT JOIN "Ring" p ON p.id = r."parentId" WHERE r.slug = '${slug}';`)

  beforeAll(() => {
    makePublicTestClient()
    second = makeTestClient('second')
    secondDid = getRuntime().secondActorDid
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation(resident)
    localDb.userDID.findUnique.mockImplementation(async ({ where }: any) =>
      where.userId === 'second' ? { userId: 'second', did: secondDid } : where.did === actorDid ? { userId: 'main' } : null
    )
    makeRing(SOLO, secondDid, `(SELECT id FROM "Ring" WHERE slug = 'spool')`, 'PRIVATE')
    makeRing(CHILD, actorDid, `(SELECT id FROM "Ring" WHERE slug = '${SOLO}')`, 'PUBLIC')
    join(SOLO, actorDid, 'ACTIVE')
  })

  afterAll(() => {
    hubSql(`DELETE FROM "Ring" WHERE slug IN ('${SOLO}', '${CHILD}');`)
  })

  test('a PRIVATE ring is invisible to the public reader, so its owner reads it: shared while someone else is in it', async () => {
    clearCache()
    expect(await ringHubClientModule.getPublicRingHubClient().getRing(SOLO)).toBeNull()

    expect((await sharedOwnedRings('second', [owned])).map((r) => r.ringSlug)).toEqual([SOLO])
    const [kept] = await leaveUserRingsOnHub('second', [owned])
    expect(kept).toMatchObject({ ringSlug: SOLO, outcome: 'still_owner' })
    expect(hubSql(`SELECT count(*) FROM "Ring" WHERE slug = '${SOLO}';`)).toBe('1')
  })

  test("someone waiting to be let in doesn't count: once the member leaves, it is the owner's alone", async () => {
    await client.leaveRing(SOLO)
    join(SOLO, getRuntime().adminActorDid, 'PENDING')
    clearCache()
    expect(await sharedOwnedRings('second', [owned])).toEqual([])
  })

  test('deleting it moves its fork up to its parent, and takes its memberships and PostRefs with it', async () => {
    hubSql(`INSERT INTO "PostRef" (id, "ringId", "actorDid", uri, digest, "submittedBy", status)
      SELECT gen_random_uuid()::text, id, '${actorDid}', 'https://threadstead-itest.invalid/posts/solo-old', 'sha256:solo-old', '${actorDid}', 'ACCEPTED'
      FROM "Ring" WHERE slug = '${SOLO}';`)
    const soloId = hubSql(`SELECT id FROM "Ring" WHERE slug = '${SOLO}';`)
    expect(parentSlugOf(CHILD)).toBe(SOLO)

    expect(await leaveUserRingsOnHub('second', [owned])).toEqual([{ ringSlug: SOLO, outcome: 'deleted' }])

    expect(hubSql(`SELECT count(*) FROM "Ring" WHERE slug = '${SOLO}';`)).toBe('0')
    for (const table of ['Membership', 'PostRef', 'RingRole']) {
      expect(hubSql(`SELECT count(*) FROM "${table}" WHERE "ringId" = '${soloId}';`)).toBe('0')
    }
    expect(parentSlugOf(CHILD)).toBe('spool')
    clearCache()
    expect((await client.getRingLineage(CHILD)).ancestors.map((a) => a.slug)).toEqual(['spool'])
  })

  test('the hub answers 404 to a delete of a ring that is gone, which reads here as already done', async () => {
    const attempt = second.deleteRing(SOLO)
    await expect(attempt).rejects.toBeInstanceOf(RingHubClientError)
    await expect(attempt).rejects.toMatchObject({ status: 404 })
  })

  test('the cleanup for rings earlier deletes left empty: listed from the hub database, deleted as the hub admin', async () => {
    const SITE = 'did:web:threadstead-itest.invalid'
    const GONE = `${SITE}:users:gone`
    const noAccount = async () => null
    makeRing('itest-left-empty', GONE, `(SELECT id FROM "Ring" WHERE slug = 'spool')`, 'PUBLIC')
    makeRing('itest-left-private', GONE, `(SELECT id FROM "Ring" WHERE slug = 'spool')`, 'PRIVATE')
    hubSql(`UPDATE "Membership" SET status = 'REVOKED' WHERE "actorDid" = '${GONE}' AND "ringId" IN
      (SELECT id FROM "Ring" WHERE slug = 'itest-left-empty');`)
    makeRing('itest-left-busy', GONE, `(SELECT id FROM "Ring" WHERE slug = 'spool')`, 'PUBLIC')
    join('itest-left-busy', actorDid, 'ACTIVE')

    const listed = parseListing(hubSql(LISTING_SQL))
    const bySlug = Object.fromEntries(listed.map((r) => [r.slug, r]))
    expect(bySlug['itest-left-empty']).toEqual({ slug: 'itest-left-empty', visibility: 'PUBLIC', ownerDid: GONE, activeMemberDids: [] })
    expect(bySlug['itest-left-private'].activeMemberDids).toEqual([GONE])
    expect(bySlug['itest-left-busy']).toBeUndefined()
    expect(await reasonToKeep(bySlug.spool, SITE, noAccount)).toBe('the root ring')

    const admin = makeTestClient('admin')
    const reader = ringHubClientModule.getPublicRingHubClient()
    clearCache()
    for (const slug of ['itest-left-empty', 'itest-left-private']) {
      expect(await reasonToKeep(bySlug[slug], SITE, noAccount)).toBeNull()
      expect(await deleteEmptyRing(bySlug[slug], admin, reader)).toBe('deleted')
    }
    expect(hubSql(`SELECT count(*) FROM "Ring" WHERE slug IN ('itest-left-empty', 'itest-left-private');`)).toBe('0')
    // Run again with the same listing: nothing left to delete
    expect(await deleteEmptyRing(bySlug['itest-left-empty'], admin, reader)).toBe('gone')
    expect(await deleteEmptyRing(bySlug['itest-left-private'], admin, reader)).toBe('gone')
    hubSql(`DELETE FROM "Ring" WHERE slug = 'itest-left-busy';`)
  })

  test("a member can't delete someone else's ring, and nobody can delete the root", async () => {
    await expect(second.deleteRing(CHILD)).rejects.toMatchObject({ status: 403 })
    await expect(makeTestClient('admin').deleteRing('spool')).rejects.toMatchObject({ status: 400 })
    clearCache()
    expect(await client.getRing('spool')).not.toBeNull()
    expect(parentSlugOf(CHILD)).toBe('spool')
  })
})

describe('handing a ring to a new owner (POST /trp/rings/:slug/transfer-ownership)', () => {
  // 'second' owns both rings and plays the banned account; the main actor is
  // the member who takes over. The rings go straight into the hub's database
  // (the fork gate allows one empty fork per actor, already used above); the
  // main actor then joins through the real API.
  const { db: localDb } = jest.requireMock('@/lib/config/database/connection')
  const OWNER_SLUG = 'itest-handover'
  const ADMIN_SLUG = 'itest-handover-admin'
  const hubSql = (sql: string) =>
    execSync(`psql "${getRuntime().databaseUrl}" -v ON_ERROR_STOP=1 -q`, { input: sql, stdio: ['pipe', 'pipe', 'pipe'] })
  const roleIn = async (as: RingHubClient, slug: string) =>
    (await as.getMyMemberships({ status: 'ACTIVE', limit: 100 })).memberships.find((m) => m.ringSlug === slug)?.role
  const hubOwner = async (slug: string) => {
    clearCache()
    return (await client.getRing(slug))?.ownerDid
  }
  let second: RingHubClient
  let secondDid: string
  let site: jest.SpyInstance

  // Residents here: 'main' and 'second', each with their hub key.
  const residents = () => {
    const did: Record<string, string> = { main: actorDid, second: secondDid }
    localDb.userDID.findUnique.mockImplementation(async ({ where }: any) =>
      where.userId && did[where.userId]
        ? { userId: where.userId, did: did[where.userId] }
        : where.did === actorDid
          ? { userId: 'main' }
          : null
    )
    localDb.userDID.findMany.mockImplementation(async ({ where }: any) =>
      Object.entries(did)
        .filter(([, d]) => where.did.in.includes(d))
        .map(([userId, d]) => ({ userId, did: d }))
    )
    localDb.user.findUnique.mockImplementation(async ({ where }: any) =>
      did[where.id] ? { id: where.id, primaryHandle: `${where.id}@threadstead-itest.invalid`, moderationStatus: 'active', suspendedUntil: null } : null
    )
  }

  beforeAll(async () => {
    makePublicTestClient()
    second = makeTestClient('second')
    secondDid = getRuntime().secondActorDid
    // This site's own DID, as the hub admin.
    site = jest.spyOn(ringHubClientModule, 'getRingHubClient').mockReturnValue(makeTestClient('admin'))
    ;(createAuthenticatedRingHubClient as jest.Mock).mockImplementation((userId: 'main' | 'second') =>
      userId === 'main' ? client : makeTestClient(userId)
    )
    for (const slug of [OWNER_SLUG, ADMIN_SLUG]) {
      hubSql(`INSERT INTO "Ring" (id, slug, name, visibility, "joinPolicy", "ownerDid", "updatedAt")
          VALUES (gen_random_uuid()::text, '${slug}', 'Handover ${slug}', 'PUBLIC', 'OPEN', '${secondDid}', now());
        INSERT INTO "RingRole" (id, "ringId", name, permissions)
          SELECT gen_random_uuid()::text, r.id, n, '[]'::jsonb
          FROM "Ring" r, unnest(array['owner', 'moderator', 'member']) AS n WHERE r.slug = '${slug}';
        INSERT INTO "Membership" (id, "ringId", "actorDid", "roleId", status, "joinedAt", "updatedAt")
          SELECT gen_random_uuid()::text, r.id, '${secondDid}', rr.id, 'ACTIVE', now(), now()
          FROM "Ring" r JOIN "RingRole" rr ON rr."ringId" = r.id AND rr.name = 'owner' WHERE r.slug = '${slug}';`)
      await client.joinRing(slug)
    }
  })

  afterAll(() => {
    site.mockRestore()
    hubSql(`DELETE FROM "Ring" WHERE slug IN ('${OWNER_SLUG}', '${ADMIN_SLUG}');`)
  })

  test("a member who doesn't own the ring can't take it", async () => {
    const attempt = client.transferOwnership(OWNER_SLUG, actorDid)
    await expect(attempt).rejects.toBeInstanceOf(RingHubClientError)
    await expect(attempt).rejects.toMatchObject({ status: 403 })
    expect(await hubOwner(OWNER_SLUG)).toBe(secondDid)
  })

  test('the owner hands it over: the hub moves ownerDid and both roles', async () => {
    const result = await second.transferOwnership(OWNER_SLUG, actorDid, 'moving on')

    expect(result).toMatchObject({
      ring: { slug: OWNER_SLUG, ownerDid: actorDid },
      previousOwnerDid: secondDid,
      newOwnerDid: actorDid,
      byAdmin: false,
    })
    expect(await hubOwner(OWNER_SLUG)).toBe(actorDid)
    expect(await roleIn(client, OWNER_SLUG)).toBe('owner')
    expect(await roleIn(second, OWNER_SLUG)).toBe('member')
  })

  test('then the delete flow no longer counts it as theirs, and they leave it like any member', async () => {
    residents()
    const rings = await listUserRingMemberships('second')
    expect(rings.error).toBeUndefined()
    expect(ownedRings(rings.memberships).map((m) => m.ringSlug)).not.toContain(OWNER_SLUG)
    const membership = rings.memberships.find((m) => m.ringSlug === OWNER_SLUG)!
    expect(membership.role).toBe('member')

    expect(await leaveUserRingsOnHub('second', [membership])).toEqual([{ ringSlug: OWNER_SLUG, outcome: 'left', signer: 'member' }])
    clearCache()
    expect((await client.getRing(OWNER_SLUG))?.memberCount).toBe(1)
  })

  test('the old owner can no longer hand it anywhere', async () => {
    await expect(second.transferOwnership(OWNER_SLUG, secondDid)).rejects.toMatchObject({ status: 403 })
  })

  test("an admin lists who could take a banned owner's ring: residents here, not the owner", async () => {
    residents()
    localDb.user.findMany.mockResolvedValueOnce([{ id: 'main', primaryHandle: 'main@threadstead-itest.invalid', profile: null }])

    const candidates = await listOwnershipCandidates(ADMIN_SLUG, { id: 'an-admin', role: 'admin' })

    expect(candidates).toEqual([{ userId: 'main', handle: 'main@threadstead-itest.invalid', displayName: null, role: 'member' }])
  })

  test('someone who neither owns it nor is an admin is refused before the hub is asked', async () => {
    residents()
    const attempt = transferRingOwnership({ slug: ADMIN_SLUG, actor: { id: 'nobody', role: 'user' }, newOwnerUserId: 'main' })
    await expect(attempt).rejects.toBeInstanceOf(ApiError)
    await expect(attempt).rejects.toMatchObject({ status: 403 })
    expect(await hubOwner(ADMIN_SLUG)).toBe(secondDid)
  })

  test("an admin hands a banned owner's ring over, signed as this site, and the local owner records follow", async () => {
    residents()
    localDb.ringHubOwnership.upsert.mockClear()
    localDb.threadRing.updateMany.mockClear()

    const result = await transferRingOwnership({
      slug: ADMIN_SLUG,
      actor: { id: 'an-admin', role: 'admin' },
      newOwnerUserId: 'main',
      reason: 'Owner banned',
    })

    expect(result).toEqual({
      slug: ADMIN_SLUG,
      previousOwnerDid: secondDid,
      newOwnerDid: actorDid,
      newOwner: { id: 'main', handle: 'main@threadstead-itest.invalid' },
      signer: 'admin',
      localSynced: true,
    })
    expect(await hubOwner(ADMIN_SLUG)).toBe(actorDid)
    expect(await roleIn(second, ADMIN_SLUG)).toBe('member')
    expect(localDb.ringHubOwnership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ringSlug: ADMIN_SLUG },
        update: { ownerUserId: 'main', serverDID: actorDid },
      })
    )
    expect(localDb.threadRing.updateMany).toHaveBeenCalledWith({ where: { slug: ADMIN_SLUG }, data: { curatorId: 'main' } })
  })

  test("when the hub doesn't treat this site as an admin, the error says so and nothing moves", async () => {
    residents()
    site.mockReturnValue(makeTestClient('second')) // a signer the hub knows, without isAdmin
    try {
      const attempt = transferRingOwnership({ slug: ADMIN_SLUG, actor: { id: 'an-admin', role: 'admin' }, newOwnerUserId: 'second' })
      await expect(attempt).rejects.toMatchObject({ status: 403, message: expect.stringContaining("doesn't treat this site as an admin") })
    } finally {
      site.mockReturnValue(makeTestClient('admin'))
    }
    expect(await hubOwner(ADMIN_SLUG)).toBe(actorDid)
  })
})

describe('related-ring feeds show only rings the reader could open (scope=children|siblings|family|parent)', () => {
  // PARENT (public, main's) has two forks: SECRET (private, second's) and
  // QUIET (unlisted). LOWER (public) is a fork of SECRET. Each holds one
  // accepted post. Written straight into the hub's database.
  const PARENT = 'itest-scope-parent'
  const SECRET = 'itest-scope-secret'
  const QUIET = 'itest-scope-quiet'
  const LOWER = 'itest-scope-lower'
  const postIn = (slug: string) => `https://threadstead-itest.invalid/posts/scope-${slug}`
  const hubSql = (sql: string) =>
    execSync(`psql "${getRuntime().databaseUrl}" -v ON_ERROR_STOP=1 -q`, { input: sql, stdio: ['pipe', 'pipe', 'pipe'] })
  const feedUris = async (reader: RingHubClient, slug: string, scope: 'children' | 'siblings' | 'family' | 'parent') =>
    (await reader.getRingFeed(slug, { scope })).posts.map((p) => p.uri)

  beforeAll(() => {
    const secondDid = getRuntime().secondActorDid
    for (const [slug, owner, parent, visibility] of [
      [PARENT, actorDid, null, 'PUBLIC'],
      [SECRET, secondDid, PARENT, 'PRIVATE'],
      [QUIET, actorDid, PARENT, 'UNLISTED'],
      [LOWER, actorDid, SECRET, 'PUBLIC'],
    ] as const) {
      hubSql(`INSERT INTO "Ring" (id, slug, name, visibility, "ownerDid", "parentId", "updatedAt")
          VALUES (gen_random_uuid()::text, '${slug}', '${slug}', '${visibility}', '${owner}',
            ${parent ? `(SELECT id FROM "Ring" WHERE slug = '${parent}')` : 'NULL'}, now());
        INSERT INTO "Membership" (id, "ringId", "actorDid", status, "joinedAt", "updatedAt")
          SELECT gen_random_uuid()::text, id, '${owner}', 'ACTIVE', now(), now() FROM "Ring" WHERE slug = '${slug}';
        INSERT INTO "PostRef" (id, "ringId", "actorDid", uri, digest, "submittedBy", status)
          SELECT gen_random_uuid()::text, id, '${owner}', '${postIn(slug)}', 'sha256:scope', '${owner}', 'ACCEPTED'
          FROM "Ring" WHERE slug = '${slug}';`)
    }
  })

  afterAll(() => {
    hubSql(`DELETE FROM "Ring" WHERE slug IN ('${LOWER}', '${SECRET}', '${QUIET}', '${PARENT}');`)
  })

  test('an unsigned reader never gets posts from a private related ring', async () => {
    const pub = makePublicTestClient()
    expect(await feedUris(pub, PARENT, 'children')).toEqual([postIn(QUIET)])
    expect(await feedUris(pub, QUIET, 'siblings')).toEqual([])
    expect((await feedUris(pub, QUIET, 'family')).sort()).toEqual([postIn(PARENT), postIn(QUIET)].sort())
    expect(await feedUris(pub, LOWER, 'parent')).toEqual([])
  })

  test("a private ring's ACTIVE members read its feed, members and lineage, signed; anyone else gets 404", async () => {
    const member = makeTestClient('second')
    expect((await member.getRingFeed(SECRET, { limit: 20 })).posts.map((p) => p.uri)).toEqual([postIn(SECRET)])
    expect((await member.getRingMembers(SECRET)).members.map((m) => m.actorDid)).toEqual([getRuntime().secondActorDid])
    expect((await member.getRingLineage(SECRET)).ring.slug).toBe(SECRET)
    // Unsigned, or signed by someone who isn't in it (the main actor)
    for (const reader of [makePublicTestClient(), client]) {
      await expect(reader.getRingFeed(SECRET, { limit: 20 })).rejects.toMatchObject({ status: 404 })
      await expect(reader.getRingMembers(SECRET)).rejects.toMatchObject({ status: 404 })
      await expect(reader.getRingLineage(SECRET)).rejects.toMatchObject({ status: 404 })
    }
  })

  test('signed, the related-ring scopes and lineage include a private ring for its members only', async () => {
    const member = makeTestClient('second')
    expect((await feedUris(member, PARENT, 'children')).sort()).toEqual([postIn(QUIET), postIn(SECRET)].sort())
    expect(await feedUris(member, LOWER, 'parent')).toEqual([postIn(SECRET)])
    expect(await feedUris(client, PARENT, 'children')).toEqual([postIn(QUIET)])

    const forks = async (reader: RingHubClient) => (await reader.getRingLineage(PARENT)).descendants.map((d) => d.slug).sort()
    expect(await forks(member)).toEqual([QUIET, SECRET].sort())
    expect(await forks(client)).toEqual([QUIET])
    expect(await forks(makePublicTestClient())).toEqual([QUIET])
  })
})

describe('badges (the `badge: {}` regression)', () => {
  test('getActorBadges returns non-empty badge JSON-LD', async () => {
    const result = await client.getActorBadges(actorDid)
    expect(result.badges.length).toBeGreaterThanOrEqual(1)
    const entry = result.badges.find((b) => b.ring.slug === ringSlug)
    expect(entry).toBeDefined()
    // The hub once serialized every badge to {} via a bare `type: 'object'`
    // response schema. The contract schema also refuses empty objects; this
    // asserts the actual credential content came through.
    expect(Object.keys(entry!.badge).length).toBeGreaterThan(0)
    expect(entry!.badge).toHaveProperty('credentialSubject')
    expect(entry!.membership.status).toBe('ACTIVE')
  })
})

describe('post removal and leave', () => {
  test('curatePost(remove) as author removes the post', async () => {
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    const post = feed.posts.find((p) => p.uri === POST_URI)
    // PostRef.id is optional in the client type (some local transformers build
    // PostRefs without it), but the hub always sends it — assert before using.
    expect(post?.id).toBeDefined()
    const result = await client.curatePost(post!.id!, 'remove', { reason: 'itest cleanup' })
    expect(result.post.status).toBe('REMOVED')
    expect(result.action).toBe('remove')
  })

  test('the removed post disappears from the feed', async () => {
    // Signed by a member: the feed is ACCEPTED posts unless a member asks for
    // another status, so REMOVED posts vanish for members and non-members alike.
    const feed = await client.getRingFeed(ringSlug, { limit: 20 })
    expect(feed.posts.find((p) => p.uri === POST_URI)).toBeUndefined()
  })

  test('leaveRing succeeds and memberships empty out', async () => {
    await expect(client.leaveRing(ringSlug)).resolves.toBeUndefined()
    const result = await client.getMyMemberships({ status: 'ACTIVE' })
    expect(result.memberships.find((m) => m.ringSlug === ringSlug)).toBeUndefined()
  })
})
