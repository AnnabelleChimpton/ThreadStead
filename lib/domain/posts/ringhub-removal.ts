/**
 * Remove a ThreadStead post's PostRefs from Ring Hub before the local post is
 * deleted. Shared by author deletion (pages/api/posts/delete.ts) and admin
 * deletion (pages/api/admin/delete-post.ts).
 *
 * Ownership: Ring Hub owns PostRefs, ThreadStead owns posts. create.ts submits
 * each PostRef signed as the AUTHOR and records the hub's PostRef id per ring
 * in post.threadRingPostIds[slug]. The hub's POST /trp/curate looks the ref up
 * by that PostRef id (never by our local post id) and only lets the author
 * (actorDid / submittedBy) or a ring moderator act on it, so removal is signed
 * as the author. An author removal is global on the hub (every ref with the
 * same uri + actorDid), so one successful call usually covers every ring.
 *
 * Never throws: a hub failure must not block local deletion.
 */

import { db } from '@/lib/config/database/connection'
import { queuePostChange, syncChanges } from './ring-delivery'
import { createAuthenticatedRingHubClient } from "@/lib/api/ringhub/ringhub-user-operations";
import { buildPostUri } from "@/lib/domain/posts/ringhub-metadata";

/** Hub feed page cap (GET /trp/rings/:slug/feed allows at most 100). */
const FEED_PAGE_SIZE = 100;

export interface RingHubRemovablePost {
  id: string;
  authorId: string;
  author: { primaryHandle: string | null };
  threadRingPostIds: unknown;
  threadRings: Array<{ threadRing: { slug: string; name?: string } }>;
}

export interface RingHubRemovalResult {
  /** True when the hub confirmed at least one removal. */
  synced: boolean;
  /** Ring slugs the hub reported as removed. */
  affectedRings: string[];
}

type HubClient = ReturnType<typeof createAuthenticatedRingHubClient>;

/**
 * Find the hub PostRef id for this post in one ring: the stored id when
 * create.ts recorded it, otherwise match the canonical URI in the ring feed
 * (posts created before threadRingPostIds existed).
 */
export async function resolvePostRefId(
  client: Pick<HubClient, "getRingFeed">,
  post: RingHubRemovablePost,
  ringSlug: string
): Promise<string | null> {
  const storedIds = (post.threadRingPostIds as Record<string, string> | null) || {};
  if (storedIds[ringSlug]) return storedIds[ringSlug];

  console.warn(`No stored ThreadRing post ID for ring ${ringSlug}, falling back to URI matching`);
  const postUri = buildPostUri(post.author.primaryHandle, post.id);
  for (let offset = 0; ; offset += FEED_PAGE_SIZE) {
    const feed = await client.getRingFeed(ringSlug, { limit: FEED_PAGE_SIZE, offset });
    const match = feed.posts.find((ref) => ref.uri === postUri);
    if (match?.id) return match.id;
    if (feed.posts.length < FEED_PAGE_SIZE || offset + feed.posts.length >= feed.total) return null;
  }
}

export async function removePostFromRingHub(
  post: RingHubRemovablePost,
  reason: string
): Promise<RingHubRemovalResult> {
  const result: RingHubRemovalResult = { synced: false, affectedRings: [] };
  const slugs = new Set([
    ...post.threadRings.map(({ threadRing }) => threadRing.slug),
    ...Object.keys(post.threadRingPostIds ?? {}),
  ]);
  if (slugs.size === 0) return result;

  let client: HubClient;
  try {
    client = createAuthenticatedRingHubClient(post.authorId);
  } catch (error) {
    console.error('Could not initialize RingHub removal', post.id, error);
    return result;
  }
  const covered = new Set<string>();

  for (const ringSlug of slugs) {
    // An earlier author removal already reached this ring.
    if (covered.has(ringSlug)) continue;

    try {
      const postRefId = await resolvePostRefId(client, post, ringSlug);
      if (!postRefId) {
        console.warn(`Could not find PostRef for post ${post.id} in ring ${ringSlug}`);
        continue;
      }

      const response = await client.curatePost(postRefId, "remove", { reason });
      covered.add(ringSlug);
      for (const ring of response.affectedRings ?? []) covered.add(ring.slug);
    } catch (error: any) {
      console.error(`Failed to remove post ${post.id} from ring ${ringSlug} on RingHub:`, {
        error: error?.message,
        status: error?.status,
      });
    }
  }

  result.affectedRings = [...covered];
  result.synced = covered.size > 0;
  return result;
}

// Both deletion routes commit the cleanup work with the deletion. Network
// failures can delay withdrawal but cannot lose the destination or block deletion.
export async function deleteAndWithdraw(post: RingHubRemovablePost, reason: string) {
  const jobs = await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Post" WHERE id = ${post.id} FOR UPDATE`
    const links = await tx.postThreadRing.findMany({
      where: { postId: post.id }, include: { threadRing: { select: { id: true, slug: true, name: true } } },
    })
    const pending = await queuePostChange(tx, { ...post, threadRings: links })
    await tx.post.delete({ where: { id: post.id } })
    await tx.threadRing.updateMany({
      where: { id: { in: links.map(link => link.threadRingId) }, postCount: { gt: 0 } },
      data: { postCount: { decrement: 1 } },
    })
    return pending
  })
  const result = await removePostFromRingHub(post, reason)
  const known = new Set([...post.threadRings.map(r => r.threadRing.slug), ...Object.keys(post.threadRingPostIds ?? {})])
  const uncertain = jobs.filter(job => !known.has(job.slug))
  await syncChanges(uncertain)
  if (result.synced) {
    await db.ringDelivery.deleteMany({
      where: { postId: post.id, slug: { in: result.affectedRings } },
    }).catch(error => console.error('Could not clear removal jobs', error))
  }
  return result
}
