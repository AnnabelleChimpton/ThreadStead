import type { RingHubClient } from './ringhub-client'

/** Follow visible pages only. Stop if the hub repeats a page or stops making progress. */
export async function activeBadges(client: Pick<RingHubClient, 'getActorBadges'>, did: string) {
  const limit = 100
  const first = await client.getActorBadges(did, { status: 'active', limit })
  const badges = [...first.badges]
  let page = first
  while (page.hasMore && page.badges.length && badges.length < first.total) {
    const offset = badges.length
    page = await client.getActorBadges(did, { status: 'active', limit, offset })
    if (page.offset !== offset) break
    badges.push(...page.badges)
  }
  return { ...first, badges, hasMore: badges.length < first.total }
}
