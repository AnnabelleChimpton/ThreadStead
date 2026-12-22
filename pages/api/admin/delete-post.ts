import { db } from "@/lib/config/database/connection";
import { deleteAndWithdraw } from "@/lib/domain/posts/ringhub-removal";
import { apiHandler } from "@/lib/api/handler";

export default apiHandler(
  { methods: ["DELETE"], auth: "admin", rateLimit: "admin" },
  async (req, res, { user: adminUser }) => {
    const { postId } = req.body;
    if (!postId) {
      return res.status(400).json({ error: "Post ID is required" });
    }

    try {
      const post = await db.post.findUnique({
        where: { id: postId },
        include: {
          author: {
            select: {
              id: true,
              primaryHandle: true,
              profile: {
                select: {
                  displayName: true,
                },
              },
            },
          },
          threadRings: {
            include: {
              threadRing: {
                select: {
                  id: true,
                  slug: true,
                  name: true,
                },
              },
            },
          },
        },
      });

      if (!post) {
        return res.status(404).json({ error: "Post not found" });
      }

      // The post's author signs the withdrawal, even for an admin deletion.
      const { synced: ringHubSynced } = await deleteAndWithdraw(
        post,
        `Post deleted by admin: ${adminUser.primaryHandle || adminUser.id}`
      );

      res.json({
        success: true,
        ringHubSynced,
        deletedPost: {
          id: post.id,
          author: post.author.profile?.displayName || post.author.primaryHandle || "Unknown",
          threadRingsRemoved: post.threadRings.map(ptr => ptr.threadRing.name),
        },
      });
    } catch (error) {
      console.error("Error deleting post:", error);
      res.status(500).json({ error: "Failed to delete post" });
    }
  }
);
