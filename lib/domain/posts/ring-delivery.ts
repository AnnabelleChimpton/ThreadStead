import type { Post, Prisma, RingDelivery } from '@prisma/client'
import { db } from '@/lib/config/database/connection'
import { createAuthenticatedRingHubClient } from '@/lib/api/ringhub/ringhub-user-operations'
import { buildPostUri, generateExcerpt, generateTextPreview } from './ringhub-metadata'
import { mirrorRingResults } from './ring-mirrors'
import { journalMetadata } from './request'
import type { RingHubRemovablePost } from './ringhub-removal'

const nextAttempt = () => new Date(Date.now() + 60_000)

export function ringMetadata(post: Post | null, handle: string | null, slug: string, name: string) {
  const shared = { platform: 'blog', threadRingSlug: slug, threadRingName: name }
  if (post?.visibility !== 'public') return { ...shared, title: '', textPreview: '', excerpt: '' }
  return {
    ...(journalMetadata(post.metadata) ?? {}),
    ...shared,
    title: post.title.length > 200 ? post.title.slice(0, 197) + '...' : post.title,
    textPreview: generateTextPreview(post.bodyText, post.bodyHtml, post.bodyMarkdown),
    excerpt: generateExcerpt(post.bodyText, post.bodyHtml, post.bodyMarkdown),
    publishedAt: (post.publishedAt ?? post.createdAt).toISOString(),
    threadsteadUserId: post.authorId,
    authorHandle: handle,
    isSpoiler: post.isSpoiler,
    contentWarning: post.contentWarning,
  }
}

// Serialize registration with edits/deletes, never with a network request.
// The durable destination is visible even if the hub accepts and its reply is lost.
export async function beginDelivery(postId: string, authorId: string, slug: string, name: string, uri: string) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Post" WHERE id = ${postId} FOR UPDATE`
    const post = await tx.post.findUnique({ where: { id: postId } })
    if (!post || post.authorId !== authorId || post.visibility !== 'public')
      throw Error('Post is no longer public')
    const dueAt = nextAttempt()
    const job = await tx.ringDelivery.upsert({
      where: { postId_slug: { postId, slug } },
      create: { postId, slug, name, authorId, uri, dueAt },
      update: { revision: { increment: 1 }, dueAt, name, attempts: 0 },
    })
    return { post, job }
  })
}

// Run in the transaction that changes or deletes the post, after locking it.
// Import legacy, pending and partly written associations from either mirror.
export async function queuePostChange(tx: Prisma.TransactionClient, post: RingHubRemovablePost) {
  const postId = post.id
  const names = new Map(Object.keys(post.threadRingPostIds ?? {}).map((slug) => [slug, slug]))
  for (const { threadRing } of post.threadRings) names.set(threadRing.slug, threadRing.name ?? threadRing.slug)
  const uri = buildPostUri(post.author.primaryHandle, postId)
  if (names.size)
    await tx.ringDelivery.createMany({
      data: Array.from(names, ([slug, name]) => ({ postId, authorId: post.authorId, slug, name, uri })),
      skipDuplicates: true,
    })
  await tx.ringDelivery.updateMany({
    where: { postId },
    data: { revision: { increment: 1 }, dueAt: nextAttempt(), attempts: 0 },
  })
  return tx.ringDelivery.findMany({ where: { postId } })
}

const version = ({ postId, slug, revision }: RingDelivery) => ({ postId, slug, revision })

export async function finishDelivery(job: RingDelivery) {
  return db.ringDelivery.updateMany({ where: version(job), data: { dueAt: null, attempts: 0 } })
}

// A missing post means withdrawal. An uncertain submission may never have
// arrived, so use an author-only update which cannot create a new reference.
export async function syncDelivery(job: RingDelivery): Promise<void> {
  try {
    const post = await db.post.findUnique({
      where: { id: job.postId },
      include: {
        author: { select: { primaryHandle: true } },
        threadRings: { where: { threadRing: { slug: job.slug } }, select: { threadRingId: true } },
      },
    })
    const client = createAuthenticatedRingHubClient(job.authorId)
    const ref = await client.submitPost(job.slug, {
      uri: job.uri,
      digest: 'sha256:' + job.postId,
      revision: job.revision,
      updateOnly: true,
      redact: post?.visibility !== 'public',
      metadata: ringMetadata(post, post?.author.primaryHandle ?? null, job.slug, job.name),
    })
    if (!post) {
      await client.curatePost(ref.id, 'remove', { reason: 'Post deleted' })
      await db.ringDelivery.deleteMany({ where: version(job) })
    } else {
      // A lost submit acknowledgement can leave the local ID or link missing.
      // The hub's update-only reply proves which reference exists.
      if (!ref?.id) throw Error('Missing hub post ID')
      const savedId = (post.threadRingPostIds as Record<string, string> | null)?.[job.slug]
      const mirrored = savedId === ref.id && (ref.status === 'PENDING' || post.threadRings.length > 0)
      const complete =
        mirrored ||
        (await mirrorRingResults({
          postId: job.postId,
          userId: job.authorId,
          results: [
            {
              slug: job.slug,
              name: job.name,
              hubPostId: ref.id,
              status: ref.status === 'PENDING' ? 'pending' : 'posted',
            },
          ],
        }))
      if (!complete) throw Error('Ring mirrors incomplete')
      await finishDelivery(job)
    }
  } catch (error) {
    const failure = error as { status?: number; data?: { error?: string } }
    // Allow a first submission still in transit to arrive before retiring a miss.
    const absent =
      failure.status === 404 && ['Reference not found', 'Not found'].includes(failure.data?.error ?? '')
    if (absent && job.attempts >= 2) {
      await db.ringDelivery.deleteMany({ where: version(job) })
      return
    }
    if (!absent) console.error('Ring sync pending', job.postId, job.slug, failure.status)
    await db.ringDelivery.updateMany({
      where: version(job),
      data: { attempts: { increment: 1 }, dueAt: new Date(Date.now() + 60_000 * 2 ** Math.min(job.attempts, 6)) },
    })
  }
}

// A late acknowledgement cannot clear work that a concurrent edit scheduled.
export async function acknowledgeDelivery(job: RingDelivery) {
  const done = await finishDelivery(job)
  if (done.count) return
  const current = await db.ringDelivery.findUnique({
    where: { postId_slug: { postId: job.postId, slug: job.slug } },
  })
  if (current) await syncDelivery(current)
}

export async function syncChanges(jobs: RingDelivery[]) {
  // Bound fan-out for posts sent to many rings. Failed work is already durable.
  const pending = jobs.values()
  await Promise.all(
    Array.from({ length: Math.min(4, jobs.length) }, async () => {
      for (const job of pending) {
        try {
          await syncDelivery(job)
        } catch (error) {
          console.error('Failed to record ring delivery', job.postId, error)
        }
      }
    }),
  )
}

export function startDeliveryRetries() {
  const runtime = globalThis as typeof globalThis & { ringRetriesStarted?: boolean }
  if (process.env.NODE_ENV !== 'production' || runtime.ringRetriesStarted) return
  runtime.ringRetriesStarted = true
  async function tick() {
    try {
      await syncChanges(
        await db.ringDelivery.findMany({
          where: { dueAt: { lte: new Date() } },
          orderBy: { dueAt: 'asc' },
          take: 40,
        }),
      )
    } catch (error) {
      console.error('Ring retry failed', error)
    } finally {
      setTimeout(tick, 30_000).unref()
    }
  }
  setTimeout(tick, 30_000).unref()
}
