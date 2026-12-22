import { db } from '@/lib/config/database/connection'
import { getSiteBaseUrl } from '@/lib/config/site-url'
import type { RingPostResult } from './ring-submission'

export interface MirrorRingResultsInput {
  postId: string
  userId: string
  results: RingPostResult[]
}

/**
 * Writes ThreadStead's two mirrors of what the hub accepted:
 *  - merges hub PostRef ids into Post.threadRingPostIds (keeps earlier rings)
 *  - links the post to each 'posted' ring (PostThreadRing) and bumps that
 *    ring's postCount, creating a local ThreadRing row for a hub ring we
 *    haven't seen yet. A ring the post is already linked to is left alone,
 *    so sending again never double-counts.
 *
 * Only 'posted' rings get a link. A 'pending' ring keeps its PostRef id (so
 * removal can find it) but isn't shown as "Posted to" until it's accepted.
 */
export async function mirrorRingResults({ postId, userId, results }: MirrorRingResultsInput): Promise<boolean> {
  let complete = true
  const newIds: Record<string, string> = Object.create(null)
  for (const r of results) {
    if (r.hubPostId) newIds[r.slug] = r.hubPostId
  }
  if (Object.keys(newIds).length > 0) {
    try {
      // Merge against the locked row so concurrent additions retain both IDs.
      await db.$executeRaw`UPDATE "Post"
        SET "threadRingPostIds" = COALESCE(NULLIF("threadRingPostIds", 'null'::jsonb), '{}'::jsonb) || ${JSON.stringify(newIds)}::jsonb
        WHERE id = ${postId}`
    } catch (idMapError) {
      complete = false
      console.error('Failed to save Ring Hub post ids:', idMapError)
    }
  }

  const postedSlugs = results.filter((r) => r.status === 'posted').map((r) => r.slug)
  if (postedSlugs.length === 0) return complete
  const nameBySlug = new Map(results.map((r) => [r.slug, r.name]))

  try {
    const localRings = await db.threadRing.findMany({
      where: { slug: { in: postedSlugs } },
      select: { id: true, slug: true, name: true },
    })
    const ringsBySlug = new Map(localRings.map((ring) => [ring.slug, ring]))

    // Create missing local ThreadRing records for Ring Hub rings. The hub
    // owns the ring, so the poster isn't its curator: name the owner we
    // track in RingHubOwnership, or no one (ownership transfer fills it in).
    const missingSlugs = postedSlugs.filter((s) => !ringsBySlug.has(s))
    const owners =
      missingSlugs.length > 0
        ? await db.ringHubOwnership.findMany({
            where: { ringSlug: { in: missingSlugs } },
            select: { ringSlug: true, ownerUserId: true },
          })
        : []
    const ownerBySlug = new Map(owners.map((o) => [o.ringSlug, o.ownerUserId]))
    for (const slug of missingSlugs) {
      try {
        const ringName = nameBySlug.get(slug) || slug
        const created = await db.threadRing.upsert({
          where: { slug },
          update: { slug },
          create: {
            uri: `${getSiteBaseUrl()}/tr/${slug}`,
            name: ringName,
            slug,
            description: `RingHub ThreadRing: ${ringName}`,
            visibility: 'public',
            curatorId: ownerBySlug.get(slug) ?? null,
            joinType: 'open',
            postCount: 0,
            memberCount: 1,
          },
          select: { id: true, slug: true, name: true },
        })
        ringsBySlug.set(slug, created)
      } catch (createError) {
        complete = false
        console.error(`Failed to create local ThreadRing ${slug}:`, createError)
      }
    }

    const ringIds = Array.from(ringsBySlug.values()).map((ring) => ring.id)
    if (ringIds.length === 0) return false
    await db.$transaction(async (tx) => {
      const added = await tx.postThreadRing.createManyAndReturn({
        data: ringIds.sort().map((threadRingId) => ({ postId, threadRingId, addedBy: userId })),
        skipDuplicates: true,
        select: { threadRingId: true },
      })
      if (added.length)
        await tx.threadRing.updateMany({
          where: { id: { in: added.map((row) => row.threadRingId) } },
          data: { postCount: { increment: 1 } },
        })
    })
  } catch (localAssocError) {
    complete = false
    console.error('Failed to create local PostThreadRing associations:', localAssocError)
  }
  return complete
}
