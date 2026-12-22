import type { NextApiRequest, NextApiResponse } from "next";
import { Prisma, Visibility } from "@prisma/client";
import { db } from "@/lib/config/database/connection";
import { PROFILE_WITHOUT_PAGE } from "@/lib/domain/profile/profile-fields";

import { getSessionUser } from "@/lib/auth/server";
import { cleanAndNormalizeHtml, markdownToSafeHtml } from "@/lib/utils/sanitization/html";
import { queuePostChange, syncChanges } from "@/lib/domain/posts/ring-delivery";
import { withCsrfProtection } from "@/lib/server/http/csrf";
import { withRateLimit } from "@/lib/server/http/rate-limit";
import { queueTellLinkedSites } from "@/lib/webmentions/send";
import { validatePostTitle } from "@/lib/domain/validation";
import { UNTITLED_POST } from "@/lib/domain/posts/title";
import { journalMetadata, updatePostSchema } from "@/lib/domain/posts/request";
import { validationMessage } from "@/lib/api/validation";

type PostIntent = "sharing" | "asking" | "feeling" | "announcing" | "showing" | "teaching" | "looking" | "celebrating" | "recommending";

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const me = await getSessionUser(req);
  if (!me) return res.status(401).json({ error: "not logged in" });

  const parsed = updatePostSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: validationMessage(parsed.error.issues) });
  const { id, title, bodyText, bodyHtml, bodyMarkdown, visibility, intent, isSpoiler, contentWarning, metadata } = parsed.data;

  // First, verify that the user owns this post
  const existingPost = await db.post.findUnique({
    where: { id },
    include: { author: true }
  });

  if (!existingPost) {
    return res.status(404).json({ error: "Post not found" });
  }

  if (existingPost.authorId !== me.id) {
    return res.status(403).json({ error: "You can only edit your own posts" });
  }

  const data: {
    title?: string;
    bodyText?: string | null;
    bodyHtml?: string | null;
    bodyMarkdown?: string | null;
    visibility?: Visibility;
    intent?: PostIntent | null;
    isSpoiler?: boolean;
    contentWarning?: string | null;
    metadata?: any;
  } = {};

  // Handle content updates
  // The same title rules as a new post (edits skipped them: empty, too long, reserved)
  if (typeof title === "string") {
    const titleValidation = validatePostTitle(title || UNTITLED_POST);
    if (!titleValidation.ok) return res.status(400).json({ error: titleValidation.message, code: titleValidation.code });
    data.title = titleValidation.normalized;
  }
  if (typeof bodyText === "string") {
    data.bodyText = bodyText;
    data.bodyHtml = null; // Clear HTML when switching to text
    data.bodyMarkdown = null; // Clear markdown when switching to text
  }
  if (typeof bodyMarkdown === "string") {
    data.bodyMarkdown = bodyMarkdown;
    data.bodyHtml = markdownToSafeHtml(bodyMarkdown);
    data.bodyText = null; // Clear text when switching to markdown
  } else if (typeof bodyHtml === "string") {
    data.bodyHtml = cleanAndNormalizeHtml(bodyHtml);
    data.bodyMarkdown = null; // Clear markdown when switching to HTML
    data.bodyText = null; // Clear text when switching to HTML
  }

  // Handle other field updates
  if (visibility && ["public", "followers", "friends", "private"].includes(visibility)) {
    data.visibility = visibility as Visibility;
  }

  if (intent !== undefined) {
    data.intent = intent || null;
  }

  if (typeof isSpoiler === "boolean") {
    data.isSpoiler = isSpoiler;
    if (!isSpoiler) {
      data.contentWarning = null; // Clear warning if not a spoiler
    }
  }

  if (typeof contentWarning === "string") {
    data.contentWarning = contentWarning.trim() || null;
  }

  if (metadata !== undefined) {
    // Only the editor's journal fields (lib/domain/posts/request.ts)
    data.metadata = journalMetadata(metadata) ?? Prisma.DbNull;
  }

  const { updated, jobs } = await db.$transaction(async tx => {
    const updated = await tx.post.update({
      where: { id },
      data: { ...data, updatedAt: new Date() },
      include: {
        author: { include: { profile: PROFILE_WITHOUT_PAGE } },
        threadRings: { include: { threadRing: true } },
      },
    });
    return { updated, jobs: await queuePostChange(tx, updated) };
  });
  await syncChanges(jobs);

  // Webmentions when what readers see changed: to the sites it links to now,
  // and to ones the old version linked to if that version was public too
  const sendable = (p: { visibility: string; contentWarning: string | null; isSpoiler: boolean }) =>
    p.visibility === "public" && !p.contentWarning && !p.isSpoiler;
  if (
    updated.bodyHtml !== existingPost.bodyHtml ||
    sendable(updated) !== sendable(existingPost)
  ) {
    queueTellLinkedSites(db, updated.id, {
      authorId: me.id,
      previousHtml: sendable(existingPost) ? existingPost.bodyHtml : null,
    });
  }

  res.json({ post: updated });
}

// Apply CSRF protection and rate limiting
export default withRateLimit('posts')(withCsrfProtection(handler));
