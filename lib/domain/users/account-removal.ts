/**
 * Deleting an account, the deliberate second step after a ban
 * (EXTERNAL_AUDIT_REVIEW S-2).
 *
 * Ownership: Ring Hub owns PostRefs, ThreadStead owns posts and the user's
 * signing key (UserDID). A bare `db.user.delete` cascades the posts and the
 * UserDID row away but leaves every PostRef on the hub, which keeps serving
 * them in ring feeds and counting them in postCount. So the hub removal runs
 * first, while the key still exists:
 *
 *  - signed as the author (lib/domain/posts/ringhub-removal.ts does the same
 *    for one post). The hub's POST /trp/curate then marks every PostRef with
 *    the same uri + actorDid REMOVED, in all rings at once;
 *  - if the account has no key here, or the author call fails, signed as the
 *    ring owner (moderate_posts, that ring only), the same fallback as
 *    scripts/reconcile-orphan-postrefs.ts --owner-fallback.
 *
 * REMOVED PostRefs stay in the hub DB with an audit row but leave
 * GET /trp/rings/:slug/feed and the ring's count.
 *
 * Then the account leaves its rings, the same way: Ring Hub owns
 * memberships, keyed by the account's DID, and counts ACTIVE ones in
 * memberCount. POST /trp/leave signed as the member (the only way to list
 * them is GET /trp/my/memberships, signed as the member too), or, if that
 * fails, DELETE /trp/rings/:slug/members/:did signed as the ring owner.
 * An account with no key here never joined a ring as itself, so it has
 * nothing to leave.
 *
 * A ring the account OWNS and is the only member of goes with it:
 * DELETE /trp/rings/:slug, signed as the owner while still a member (the hub
 * wants delete_ring). The hub moves its forks up to its parent and drops its
 * memberships, badges and PostRefs; here its mirror rows go too, or its page
 * would still render from them. One that still has other members blocks the
 * delete: the hub refuses an owner's leave while other members remain, so
 * after the delete nobody could moderate it. The admin hands each one to
 * another member first (lib/domain/threadrings/ownership-transfer.ts, signed
 * as this site, the hub admin); the old owner is then a plain member and
 * leaves like one. The admin can still go ahead (`force`); then those rings
 * stay on the hub with an owner who is gone.
 *
 * If any hub step fails the account is NOT deleted unless the admin says so
 * (`force`), because after the delete only the ring owner can clean up.
 */
import { Prisma } from "@prisma/client";
import { db } from "@/lib/config/database/connection";
import { ApiError } from "@/lib/api/errors";
import { getPublicRingHubClient, getRingHubClient } from "@/lib/api/ringhub/ringhub-client";
import { createAuthenticatedRingHubClient } from "@/lib/api/ringhub/ringhub-user-operations";
import { resolvePostRefId, type RingHubRemovablePost } from "@/lib/domain/posts/ringhub-removal";
import { isRestricted, MAX_REASON_LENGTH, MODERATION_SELECT } from "@/lib/domain/users/moderation";
import { tombstonesForUser } from "@/lib/domain/users/handle-tombstones";
import { invalidateServedDids } from "@/lib/domain/bluesky/served-dids";
import { recomputeSites, sitesTouchedBy } from "@/lib/indie-index/tiers";
import { deleteObjects, keyFromPublicUrl } from "@/lib/storage/r2";
import { ownUploadPrefixes } from "@/lib/storage/own-files";
import { customSlotUrls } from "@/lib/pixel-homes/custom-art";

export interface RingPostRemoval {
  postId: string;
  ringSlug: string;
  /** removed: this call took it off; covered: an earlier author call did; not_on_hub: nothing to remove. */
  outcome: "removed" | "covered" | "not_on_hub" | "failed";
  signer?: "author" | "owner";
  error?: string;
}

export interface UserHubCleanup {
  /** Whether the account still has its signing key here. */
  hadKey: boolean;
  removals: RingPostRemoval[];
  failed: RingPostRemoval[];
}

export interface RingLeave {
  ringSlug: string;
  /**
   * left: off the member list (by the member, or removed by the ring owner);
   * deleted: an owned ring they were the only member of, gone from the hub;
   * not_member: the hub had no membership to end; still_owner: an owned ring
   * with other members, which the hub won't let its owner leave.
   */
  outcome: "left" | "deleted" | "not_member" | "still_owner" | "failed";
  signer?: "member" | "owner";
  error?: string;
}

export interface RingMembership {
  ringSlug: string;
  ringName: string;
  role: string | null;
  status: string;
}

export interface UserRingMemberships {
  hadKey: boolean;
  memberships: RingMembership[];
  /** The hub wouldn't list them; set instead of throwing. */
  error?: string;
}

type Curator = { curatePost(postRefId: string, action: "remove", options?: { reason?: string }): Promise<any> };
type RingOwner = Curator & { removeMember(slug: string, memberDid: string): Promise<any> };
type MembershipReader = {
  getMyMemberships(options?: { status?: "ACTIVE" | "PENDING" | "REVOKED"; limit?: number; offset?: number }): Promise<{
    memberships: RingMembership[];
    hasMore: boolean;
  }>;
};
type Leaver = { leaveRing(slug: string): Promise<void> };
type OwnRingReader = {
  getRingAsMember(slug: string): Promise<{ ownerDid?: string; memberCount?: number } | null>;
};
type Member = Leaver & OwnRingReader & { deleteRing(slug: string): Promise<void> };

/**
 * Who can moderate each ring here: its owner's key, or the instance's own
 * DID for rings the server created. Looked up once per ring.
 */
function ringOwners(reader: { getRing(slug: string): Promise<{ ownerDid?: string } | null> }) {
  const owners = new Map<string, Promise<RingOwner | null>>();
  return (slug: string) => {
    if (!owners.has(slug)) {
      owners.set(
        slug,
        (async () => {
          const ring = await reader.getRing(slug);
          if (!ring?.ownerDid) return null;
          if (ring.ownerDid === process.env.THREADSTEAD_DID) return getRingHubClient();
          const key = await db.userDID.findUnique({ where: { did: ring.ownerDid }, select: { userId: true } });
          return key ? createAuthenticatedRingHubClient(key.userId) : null;
        })()
      );
    }
    return owners.get(slug)!;
  };
}

function errorText(error: any): string {
  return [error?.status, error?.message ?? String(error)].filter(Boolean).join(" ");
}

/** Every ring a post was ever submitted to: PostThreadRing rows plus stored PostRef ids. */
function ringSlugsOf(post: RingHubRemovablePost): string[] {
  const stored = Object.keys((post.threadRingPostIds as Record<string, string> | null) || {});
  return [...new Set([...post.threadRings.map((r) => r.threadRing.slug), ...stored])];
}

/**
 * Take every ring post of `userId` off Ring Hub. Never throws for a hub
 * failure: each one comes back in `failed`.
 */
export async function removeUserPostsFromRingHub(userId: string, reason: string): Promise<UserHubCleanup> {
  const result: UserHubCleanup = { hadKey: false, removals: [], failed: [] };
  const reader = getPublicRingHubClient();

  const posts = await db.post.findMany({
    where: { authorId: userId, OR: [{ threadRings: { some: {} } }, { threadRingPostIds: { not: Prisma.DbNull } }] },
    select: {
      id: true,
      authorId: true,
      threadRingPostIds: true,
      author: { select: { primaryHandle: true } },
      threadRings: { select: { threadRing: { select: { slug: true } } } },
    },
    orderBy: { createdAt: "asc" },
  });
  const deliveries = await db.ringDelivery.findMany({ where: { authorId: userId } });
  if (!posts.length && !deliveries.length) return result;

  // Only sign as the author with the key the hub knows. Without a UserDID
  // row the client would mint a new key, which the hub has never seen.
  result.hadKey = !!(await db.userDID.findUnique({ where: { userId }, select: { userId: true } }));
  const author = result.hadKey ? createAuthenticatedRingHubClient(userId) : null;
  const hubReason = reason.slice(0, MAX_REASON_LENGTH);

  // A lost acknowledgement or a pending withdrawal can outlive both mirrors
  // (and even the local post). Resolve these while the author can still sign.
  const stored = new Map(posts.map(p => [p.id, p.threadRingPostIds as Record<string, string> | null]));
  for (const job of deliveries) {
    if (stored.get(job.postId)?.[job.slug]) continue;
    const row = { postId: job.postId, ringSlug: job.slug };
    try {
      if (!author) throw Error("No local signing key for outstanding ring delivery");
      const ref = await author.submitPost(job.slug, {
        uri: job.uri, digest: 'sha256:' + job.postId, revision: job.revision + 1,
        updateOnly: true, redact: true,
      });
      await author.curatePost(ref.id, "remove", { reason: hubReason });
      result.removals.push({ ...row, outcome: "removed", signer: "author" });
    } catch (error: any) {
      if (error?.status === 404 && ["Not found", "Reference not found"].includes(error.data?.error)) {
        result.removals.push({ ...row, outcome: "not_on_hub" });
      } else {
        const failure = { ...row, outcome: "failed" as const, error: errorText(error) };
        result.removals.push(failure);
        result.failed.push(failure);
      }
    }
  }

  const ownerOf = ringOwners(reader);

  for (const post of posts) {
    const covered = new Set<string>();
    for (const ringSlug of ringSlugsOf(post)) {
      const record = (r: Omit<RingPostRemoval, "postId" | "ringSlug">) => {
        const row = { postId: post.id, ringSlug, ...r };
        result.removals.push(row);
        if (row.outcome === "failed") result.failed.push(row);
      };
      if (covered.has(ringSlug)) {
        record({ outcome: "covered", signer: "author" });
        continue;
      }

      let postRefId: string | null;
      try {
        postRefId = await resolvePostRefId(reader, post, ringSlug);
      } catch (error) {
        record({ outcome: "failed", error: `couldn't read the ring feed: ${errorText(error)}` });
        continue;
      }
      if (!postRefId) {
        record({ outcome: "not_on_hub" });
        continue;
      }

      let authorError: string | undefined;
      if (author) {
        try {
          const response = await author.curatePost(postRefId, "remove", { reason: hubReason });
          for (const ring of response?.affectedRings ?? []) covered.add(ring.slug);
          record({ outcome: "removed", signer: "author" });
          continue;
        } catch (error: any) {
          // A stored PostRef id the hub no longer has: nothing left to remove.
          if (error?.status === 404) {
            record({ outcome: "not_on_hub" });
            continue;
          }
          authorError = errorText(error);
        }
      }

      try {
        const owner = await ownerOf(ringSlug);
        if (!owner) {
          record({
            outcome: "failed",
            error: [authorError && `as author: ${authorError}`, "the ring owner has no key here"]
              .filter(Boolean)
              .join("; "),
          });
          continue;
        }
        await owner.curatePost(postRefId, "remove", { reason: hubReason });
        record({ outcome: "removed", signer: "owner" });
      } catch (error: any) {
        if (error?.status === 404) {
          record({ outcome: "not_on_hub" });
          continue;
        }
        record({
          outcome: "failed",
          error: [authorError && `as author: ${authorError}`, `as ring owner: ${errorText(error)}`]
            .filter(Boolean)
            .join("; "),
        });
      }
    }
  }
  return result;
}

// The hub caps /trp/my/memberships at 100 a page (ring-submission.ts pages the same way).
const MEMBERSHIP_PAGE_SIZE = 100;

/**
 * The account's ACTIVE and PENDING ring memberships on the hub, read as the
 * account. Never throws: a hub failure comes back in `error`.
 */
export async function listUserRingMemberships(userId: string): Promise<UserRingMemberships> {
  const result: UserRingMemberships = { hadKey: false, memberships: [] };

  result.hadKey = !!(await db.userDID.findUnique({ where: { userId }, select: { userId: true } }));
  if (!result.hadKey) return result;

  const member: MembershipReader = createAuthenticatedRingHubClient(userId);
  try {
    for (const status of ["ACTIVE", "PENDING"] as const) {
      for (let offset = 0; ; offset += MEMBERSHIP_PAGE_SIZE) {
        const page = await member.getMyMemberships({ status, limit: MEMBERSHIP_PAGE_SIZE, offset });
        result.memberships.push(
          ...page.memberships.map((m) => ({ ringSlug: m.ringSlug, ringName: m.ringName, role: m.role, status: m.status }))
        );
        if (!page.hasMore || page.memberships.length < MEMBERSHIP_PAGE_SIZE) break;
      }
    }
  } catch (error) {
    result.error = `couldn't list their rings: ${errorText(error)}`;
  }
  return result;
}

/** The rings in this list the account owns. */
export function ownedRings(memberships: RingMembership[]): RingMembership[] {
  return memberships.filter((m) => m.role === "owner" && m.status === "ACTIVE");
}

/**
 * The rings it owns that still have other members: these need a new owner
 * before it can go (the rest are deleted with it). Read as the owner, since a
 * PRIVATE ring is 404 to anyone else. A ring the hub won't show or count
 * counts as shared (an older hub hides every private ring, a stale key gets
 * a 404 too): better asked up front than refused halfway through a delete.
 * Throws when the hub can't say.
 */
export async function sharedOwnedRings(userId: string, memberships: RingMembership[]): Promise<RingMembership[]> {
  const owned = ownedRings(memberships);
  if (owned.length === 0) return [];
  const owner: OwnRingReader = createAuthenticatedRingHubClient(userId);
  const shared = await Promise.all(
    owned.map(async (r) => {
      const ring = await owner.getRingAsMember(r.ringSlug);
      return !ring || (ring.memberCount ?? 2) > 1;
    })
  );
  return owned.filter((_, i) => shared[i]);
}

/**
 * Everything kept here under a ring's slug, once the hub has deleted it: its
 * mirror (posts' links, members, badge and forks cascade), who owns it here,
 * and its outside-site rule, stops and click counts, which a new ring with
 * the same slug would otherwise inherit. Right away, not with the account: a
 * retry won't list the ring again.
 */
export async function forgetRing(slug: string): Promise<void> {
  try {
    await db.$transaction([
      db.threadRing.deleteMany({ where: { slug } }),
      db.ringHubOwnership.deleteMany({ where: { ringSlug: slug } }),
      db.ringSiteSettings.deleteMany({ where: { ringSlug: slug } }),
      db.ringStop.deleteMany({ where: { ringSlug: slug } }),
      db.ringDoorwayCount.deleteMany({ where: { ringSlug: slug } }),
    ]);
  } catch (error) {
    console.error(`Couldn't remove ring ${slug} here after deleting it on Ring Hub:`, error);
  }
}

/**
 * End each membership on the hub: left as the member, or removed by the ring
 * owner when that fails. An owned ring they're the only member of is deleted
 * instead; one the hub won't let its owner leave (other members remain) is
 * reported as still_owner, not failed. Never throws.
 */
export async function leaveUserRingsOnHub(userId: string, memberships: RingMembership[]): Promise<RingLeave[]> {
  if (memberships.length === 0) return [];
  const reader = getPublicRingHubClient();
  const key = await db.userDID.findUnique({ where: { userId }, select: { did: true } });
  if (!key) return [];

  const member: Member = createAuthenticatedRingHubClient(userId);
  const ownerOf = ringOwners(reader);
  const leaves: RingLeave[] = [];

  for (const membership of memberships) {
    const ringSlug = membership.ringSlug;
    const owns = membership.role === "owner";
    if (owns) {
      // Read just now, so a ring someone joined since is never deleted
      try {
        const ring = await member.getRingAsMember(ringSlug);
        if (ring?.ownerDid === key.did && (ring.memberCount ?? 2) <= 1) {
          try {
            await member.deleteRing(ringSlug);
          } catch (error: any) {
            // The hub answers 404 for a ring that isn't there: already gone
            if (error?.status !== 404) throw error;
          }
          await forgetRing(ringSlug);
          leaves.push({ ringSlug, outcome: "deleted" });
          continue;
        }
      } catch (error) {
        leaves.push({ ringSlug, outcome: "failed", error: `deleting it: ${errorText(error)}` });
        continue;
      }
    }

    let memberError: string;
    try {
      await member.leaveRing(ringSlug);
      leaves.push({ ringSlug, outcome: "left", signer: "member" });
      continue;
    } catch (error: any) {
      if (error?.status === 404) {
        leaves.push({ ringSlug, outcome: "not_member" });
        continue;
      }
      // The hub's "Transfer ownership required": an owner with other members.
      if (owns && error?.status === 400) {
        leaves.push({ ringSlug, outcome: "still_owner", error: errorText(error) });
        continue;
      }
      memberError = errorText(error);
    }

    // The ring owner can't remove themselves, so an owned ring ends here.
    if (owns) {
      leaves.push({ ringSlug, outcome: "failed", error: `as member: ${memberError}` });
      continue;
    }
    try {
      const owner = await ownerOf(ringSlug);
      if (!owner) {
        leaves.push({ ringSlug, outcome: "failed", error: `as member: ${memberError}; the ring owner has no key here` });
        continue;
      }
      await owner.removeMember(ringSlug, key.did);
      leaves.push({ ringSlug, outcome: "left", signer: "owner" });
    } catch (error: any) {
      leaves.push(
        error?.status === 404
          ? { ringSlug, outcome: "not_member" }
          : { ringSlug, outcome: "failed", error: `as member: ${memberError}; as ring owner: ${errorText(error)}` }
      );
    }
  }
  return leaves;
}

export interface DeleteAccountOptions {
  actorId: string;
  userId: string;
  /** Delete even though some hub cleanup failed, or the account owns rings with other members. */
  force?: boolean;
  reason?: string;
}

export interface AccountRemovalReport {
  posts: UserHubCleanup;
  /** The memberships the hub listed (empty without a key). */
  memberships: RingMembership[];
  /** Rings it owns that still have other members: these block the delete. */
  ownedRings: RingMembership[];
  leaves: RingLeave[];
  /** Every hub step that failed, posts and rings, as one readable line each. */
  failures: string[];
}

export type DeleteAccountResult = {
  deleted: boolean;
  /** Why nothing was deleted: the account owns rings, or a hub step failed. */
  blockedBy?: "owns_rings" | "hub_failures";
  handle: string | null;
  report: AccountRemovalReport;
};

function failureLines(posts: UserHubCleanup, rings: UserRingMemberships, leaves: RingLeave[]): string[] {
  return [
    ...posts.failed.map((f) => `post ${f.postId} in ${f.ringSlug}: ${f.error}`),
    ...(rings.error ? [rings.error] : []),
    ...leaves.filter((l) => l.outcome === "failed").map((l) => `leaving ${l.ringSlug}: ${l.error}`),
  ];
}

/**
 * Their files in storage, from every row that points at one: media (with
 * each song's sound bank), profile photos and banner, home art and its
 * snapshots. Only keys under their own upload prefixes, so a URL that names
 * someone else's file can never take it with them.
 */
async function accountFileKeys(userId: string): Promise<string[]> {
  const [media, profile, home] = await Promise.all([
    db.media.findMany({ where: { userId }, select: { thumbnailUrl: true, mediumUrl: true, fullUrl: true, soundBankUrl: true } }),
    db.profile.findUnique({
      where: { userId },
      select: { avatarUrl: true, avatarFullUrl: true, avatarMediumUrl: true, avatarThumbnailUrl: true, bannerUrl: true },
    }),
    db.userHomeConfig.findUnique({ where: { userId }, select: { customAssets: true, snapshotUrl: true, snapshotCardUrl: true } }),
  ]);
  const urls = [
    ...media.flatMap((m) => Object.values(m)),
    ...Object.values(profile ?? {}),
    ...customSlotUrls(home?.customAssets),
    home?.snapshotUrl,
    home?.snapshotCardUrl,
  ];
  const own = ownUploadPrefixes(userId);
  const keys = urls.flatMap((url) => {
    const key = url ? keyFromPublicUrl(url.split(/[?#]/)[0]) : null;
    return key && own.some((prefix) => key.startsWith(prefix)) ? [key] : [];
  });
  return [...new Set(keys)];
}

/** Re-tier the Indie Index sites the account touched, once its signals are gone. */
async function retierIndieSites(siteIds: string[]): Promise<void> {
  try {
    await recomputeSites(db, siteIds);
  } catch (error) {
    console.error("Couldn't update Indie Index tiers after deleting an account:", error);
  }
}

/**
 * Hard-delete a banned account. Refuses (deletes nothing, changes nothing)
 * while it owns rings with other members, unless forced, then erases it (eraseAccount) with a
 * "delete" ModerationAction row and its username tombstoned for good.
 */
export async function deleteUserAccount({
  actorId,
  userId,
  force = false,
  reason,
}: DeleteAccountOptions): Promise<DeleteAccountResult> {
  if (userId === actorId) throw new ApiError(400, "You can't delete your own account from here");
  const target = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, primaryHandle: true, ...MODERATION_SELECT },
  });
  if (!target) throw new ApiError(404, "User not found");
  if (target.role === "admin") throw new ApiError(400, "Admins can't be deleted from here");
  if (target.moderationStatus !== "banned" || !isRestricted(target)) {
    throw new ApiError(409, "Ban the account first. Deleting is the second step.");
  }

  const rings = await listUserRingMemberships(userId);
  // The hub couldn't say which are shared: ask about all of them
  const owned = force ? [] : await sharedOwnedRings(userId, rings.memberships).catch(() => ownedRings(rings.memberships));
  if (owned.length > 0) {
    const posts: UserHubCleanup = { hadKey: rings.hadKey, removals: [], failed: [] };
    return {
      deleted: false,
      blockedBy: "owns_rings",
      handle: target.primaryHandle,
      report: { posts, memberships: rings.memberships, ownedRings: owned, leaves: [], failures: failureLines(posts, rings, []) },
    };
  }

  const note = reason?.trim() || undefined;
  return eraseAccount(userId, target.primaryHandle, rings, {
    hubReason: `Account removed by an admin${note ? `: ${note}` : ""}`,
    // Banned first, so this is a removal for abuse: the name is never given out again
    removedForAbuse: true,
    audit: { actorId, reason: note },
    force,
  });
}

export interface EraseOptions {
  /** Why the hub takes the posts down, for its audit row. */
  hubReason: string;
  removedForAbuse: boolean;
  /** An admin's delete leaves a ModerationAction row; a resident leaving doesn't. */
  audit?: { actorId: string; reason?: string };
  /** Delete even though a hub step failed or a ring still needs its owner. */
  force?: boolean;
}

/**
 * The hub cleanup (ring posts off, rings left or deleted), then one transaction that
 * tombstones the username (lib/domain/users/handle-tombstones.ts), writes
 * the audit row if any (it outlives the account, with userId nulled and the
 * handle kept), fixes local ring post and member counts, removes the
 * guestbook notes they signed on other pages and their email login tokens
 * (neither has a relation to cascade), and deletes the User (posts,
 * comments, memberships, sessions, UserDID and the rest cascade). Then their
 * files leave storage. Deletes nothing, unless forced, when a hub step
 * failed or an owned ring still has other members.
 */
export async function eraseAccount(
  userId: string,
  handle: string | null,
  rings: UserRingMemberships,
  { hubReason, removedForAbuse, audit, force = false }: EraseOptions
): Promise<DeleteAccountResult> {
  const posts = await removeUserPostsFromRingHub(userId, hubReason);
  const leaves = await leaveUserRingsOnHub(userId, rings.memberships);
  const report: AccountRemovalReport = {
    posts,
    memberships: rings.memberships,
    ownedRings: ownedRings(rings.memberships).filter((r) =>
      leaves.some((l) => l.ringSlug === r.ringSlug && l.outcome === "still_owner")
    ),
    leaves,
    failures: failureLines(posts, rings, leaves),
  };
  if (!force && report.failures.length > 0) return { deleted: false, blockedBy: "hub_failures", handle, report };
  if (!force && leaves.some((l) => l.outcome === "still_owner")) return { deleted: false, blockedBy: "owns_rings", handle, report };

  const indieSites = await sitesTouchedBy(db, userId);
  const files = await accountFileKeys(userId);
  const tombstones = await tombstonesForUser(db, userId, { removedForAbuse });
  await db.$transaction([
    db.handleTombstone.createMany({ data: tombstones }),
    ...(audit
      ? [
          db.moderationAction.create({
            data: {
              action: "delete",
              userId,
              userHandle: handle,
              actorId: audit.actorId,
              reason: audit.reason?.slice(0, MAX_REASON_LENGTH) ?? null,
            },
          }),
        ]
      : []),
    // Same as pages/api/posts/delete.ts: the cascade drops PostThreadRing
    // rows but not ThreadRing.postCount.
    db.$executeRaw`
      UPDATE "ThreadRing" tr
      SET "postCount" = GREATEST(tr."postCount" - c.n, 0)
      FROM (
        SELECT ptr."threadRingId", count(*)::int AS n
        FROM "PostThreadRing" ptr JOIN "Post" p ON p.id = ptr."postId"
        WHERE p."authorId" = ${userId}
        GROUP BY ptr."threadRingId"
      ) c
      WHERE tr.id = c."threadRingId"
    `,
    // Same for ThreadRingMember rows and memberCount (pages/api/threadrings/[slug]/leave.ts).
    db.$executeRaw`
      UPDATE "ThreadRing" tr
      SET "memberCount" = GREATEST(tr."memberCount" - 1, 0)
      FROM "ThreadRingMember" m
      WHERE m."threadRingId" = tr.id AND m."userId" = ${userId}
    `,
    db.guestbookEntry.deleteMany({ where: { authorId: userId } }),
    db.emailLoginToken.deleteMany({ where: { userId } }),
    db.user.delete({ where: { id: userId } }),
  ]);
  invalidateServedDids();
  await retierIndieSites(indieSites);
  // After the commit: a file that won't delete is an orphan, logged, not a reason to keep the account
  await deleteObjects(files, { context: `account:${userId}` });

  return { deleted: true, handle, report };
}
