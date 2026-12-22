/**
 * Sending a post to rings, end to end: submit to Ring Hub (postToRings), then
 * update ThreadStead's two mirrors for what the hub accepted.
 *
 * Used by create.ts (a new post) and /api/posts/rings (an existing post, for
 * "Try again" and "Add to a ring"), so both take the same path.
 *
 * Data ownership (see ring-submission.ts): Ring Hub owns membership and the
 * PostRef. ThreadStead mirrors Post.threadRingPostIds (hub PostRef ids, used
 * for removal) and PostThreadRing rows (the "Posted to" line), only for rings
 * the hub accepted.
 */
import { mirrorRingResults } from './ring-mirrors'
export { mirrorRingResults } from './ring-mirrors'
import { acknowledgeDelivery, beginDelivery, ringMetadata } from './ring-delivery'
import type { RingDelivery } from '@prisma/client'
import { createAuthenticatedRingHubClient } from '@/lib/api/ringhub/ringhub-user-operations'
import { getSiteBaseUrl } from '@/lib/config/site-url'
import { buildPostUri } from '@/lib/domain/posts/ringhub-metadata'
import {
  postToRings,
  refuseNonPublicPost,
  type RingPostResult,
} from '@/lib/domain/posts/ring-submission'

export const OUR_END_REASON = 'Something went wrong on our end. Try again later.'

/** The post fields a ring submission needs. */
export interface PostForRings {
  id: string
  title: string
  bodyText: string | null
  bodyHtml: string | null
  bodyMarkdown: string | null
  visibility: string
  isSpoiler: boolean
  contentWarning: string | null
  metadata: unknown
  publishedAt: Date | null
}

export interface SendPostToRingsInput {
  post: PostForRings
  /** The author's primaryHandle, for the post URI. */
  authorHandle: string | null | undefined
  /** The author's user id. Only the author may send their post to a ring. */
  userId: string
  /** Ring slugs. */
  ringSlugs: string[]
  /** Set when the post answers a ring prompt. */
  promptId?: string
}

/**
 * Submits the post to each ring and mirrors the accepted ones locally.
 * Never throws: every requested ring gets a result.
 */
export async function sendPostToRings(input: SendPostToRingsInput): Promise<RingPostResult[]> {
  const { post, ringSlugs } = input
  if (ringSlugs.length === 0) return []

  // Rings are public spaces: a non-public post goes to none of them.
  const nonPublicRefusal = refuseNonPublicPost(ringSlugs, post.visibility)
  if (nonPublicRefusal) return nonPublicRefusal

  let results: RingPostResult[] = []
  try {
    results = await sendViaRingHub(input)
  } catch (error) {
    console.error('ThreadRing association error:', error)
    // Don't fail the caller; report the rings we couldn't finish.
    const reported = new Set(results.map((r) => r.slug))
    results = [
      ...results,
      ...Array.from(new Set(ringSlugs))
        .filter((slug) => !reported.has(slug))
        .map((slug) => ({ slug, name: slug, status: 'failed' as const, reason: OUR_END_REASON })),
    ]
  }
  return results
}

async function sendViaRingHub({ post, authorHandle, userId, ringSlugs, promptId }: SendPostToRingsInput): Promise<RingPostResult[]> {
  const authenticatedClient = createAuthenticatedRingHubClient(userId)

  const baseUrl = getSiteBaseUrl()
  // Unset falls back to http://localhost:3000, so it counts as localhost
  const isLocalhost = baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1')
  const uri = buildPostUri(authorHandle, post.id)

  const jobs = new Map<string, RingDelivery>()
  const results = await postToRings(authenticatedClient, ringSlugs, {
    visibility: post.visibility,
    // Dev mode workaround: a prompt response may target a ring the user
    // hasn't joined (all users used to share the server DID in dev).
    skipMembershipCheck: isLocalhost && !!promptId,
    buildSubmission: async ({ slug, name: ringName }) => {
      const promptDetails = promptId ? await lookUpPrompt(slug, promptId, isLocalhost) : null
      const { post: current, job } = await beginDelivery(post.id, userId, slug, ringName, uri)
      jobs.set(slug, job)
      const base = ringMetadata(current, authorHandle ?? null, slug, ringName)
      const submission = { uri: job.uri, digest: 'sha256:' + post.id, revision: job.revision }
      if (!promptDetails) return { ...submission, metadata: base }
      return {
        ...submission,
        metadata: {
          type: 'prompt_response',
          response: {
            promptId,
            promptTitle: promptDetails.prompt.title,
            responseType: 'direct',
            respondedAt: new Date().toISOString(),
            // Add user identification for dev mode workaround
            threadsteadUserId: userId,
          },
          ...base,
        },
      }
    },
  })

  // Leave the durable work pending if either mirror failed.
  if (!await mirrorRingResults({ postId: post.id, userId, results })) return results

  // Prompt counts are derived from feed metadata. No second feed scan is needed.
  for (const result of results) {
    const job = jobs.get(result.slug)
    if (job && result.status !== 'failed') {
      try { await acknowledgeDelivery(job) }
      catch (error) { console.error('Ring acknowledgement pending', job.postId, job.slug, error) }
    }
  }
  return results
}

async function lookUpPrompt(slug: string, promptId: string, isLocalhost: boolean): Promise<any | null> {
  // Dev mode workaround: if the prompt can't be found, treat it as a prompt
  // response anyway with minimal details.
  const devFallback = isLocalhost ? { prompt: { promptId, title: 'Dev Mode Prompt' } } : null
  try {
    const { createPromptService } = await import('@/lib/utils/data/prompt-service')
    const promptDetails = await createPromptService(slug).getPromptDetails(promptId)
    return promptDetails || devFallback
  } catch {
    return devFallback
  }
}
