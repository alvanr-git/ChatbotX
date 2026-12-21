// biome-ignore lint/style/noRestrictedImports: legacy poll handler reads integrations directly
import { db } from "@chatbotx.io/database/client"
import {
  IntegrationJobAction,
  integrationQueue,
} from "@chatbotx.io/worker-config"
import { logger } from "../../lib/logger"

interface MediaItem {
  caption?: string
  comments?: {
    data?: CommentItem[]
  }
  id: string
  media_type: string
  timestamp: string
}

interface CommentItem {
  from?: {
    id: string
    username: string
  }
  id: string
  parent_id?: string
  replies?: {
    data?: CommentItem[]
  }
  text: string
  timestamp: string
}

interface MediaResponse {
  data?: MediaItem[]
  error?: {
    code?: number
    message?: string
  }
}

export const pollInstagramComments = async (): Promise<void> => {
  try {
    const integrations = await db.query.integrationInstagramModel.findMany()

    if (!integrations.length) {
      return
    }

    for (const integration of integrations) {
      try {
        const auth = integration.auth as {
          tokens?: { accessToken?: string }
          metadata?: { version?: string }
        }
        const accessToken = auth?.tokens?.accessToken
        const igId = integration.igId
        if (!(accessToken && igId)) {
          continue
        }

        const version = auth?.metadata?.version ?? "v26.0"
        // Fetch media + nested comments + replies in 1 single Graph API call
        // (instead of 1 + 15 calls) to stay well within Meta's 200 calls/hr
        // Instagram BUC rate limit (#80002).
        const fields = encodeURIComponent(
          "id,caption,media_type,timestamp,comments.limit(25){id,text,timestamp,from{id,username},parent_id,replies{id,text,timestamp,from{id,username}}}",
        )
        const mediaUrl = `https://graph.facebook.com/${version}/${igId}/media?fields=${fields}&limit=10&access_token=${accessToken}`

        const mediaRes = await fetch(mediaUrl)
        if (!mediaRes.ok) {
          const errBody = await mediaRes.text().catch(() => "")
          logger.warn(
            { status: mediaRes.status, igId, errBody: errBody.slice(0, 300) },
            "[PollInstagramComments] Graph API media+comments fetch failed",
          )
          continue
        }
        const mediaData = (await mediaRes.json()) as MediaResponse
        const mediaItems = mediaData.data ?? []

        for (const media of mediaItems) {
          const comments = media.comments?.data ?? []

          if (comments.length > 0) {
            logger.info(
              { count: comments.length, mediaId: media.id },
              "[PollInstagramComments] Discovered comments on media",
            )
          }

          for (const comment of comments) {
            if (!(comment.id && comment.text)) {
              continue
            }

            const commentCreatedTime = Math.floor(
              new Date(comment.timestamp || Date.now()).getTime() / 1000,
            )

            await integrationQueue.add(
              IntegrationJobAction.incomingComment,
              {
                type: IntegrationJobAction.incomingComment,
                data: {
                  integrationType: "instagramFacebook",
                  integrationIdentifier: integration.igId,
                  commentData: {
                    commentId: comment.id,
                    postId: media.id,
                    parentId: comment.parent_id,
                    fromId: comment.from?.id ?? comment.id,
                    fromName: comment.from?.username ?? "instagram_user",
                    message: comment.text,
                    createdTime: commentCreatedTime,
                  },
                },
              },
              {
                jobId: `comment-incoming-${comment.id}`,
              },
            )

            for (const reply of comment.replies?.data ?? []) {
              if (!(reply.id && reply.text)) {
                continue
              }
              const replyCreatedTime = Math.floor(
                new Date(reply.timestamp || Date.now()).getTime() / 1000,
              )
              await integrationQueue.add(
                IntegrationJobAction.incomingComment,
                {
                  type: IntegrationJobAction.incomingComment,
                  data: {
                    integrationType: "instagramFacebook",
                    integrationIdentifier: integration.igId,
                    commentData: {
                      commentId: reply.id,
                      postId: media.id,
                      parentId: comment.id,
                      fromId: reply.from?.id ?? reply.id,
                      fromName: reply.from?.username ?? "instagram_user",
                      message: reply.text,
                      createdTime: replyCreatedTime,
                    },
                  },
                },
                {
                  jobId: `comment-incoming-${reply.id}`,
                },
              )
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, integrationId: integration.id },
          "[PollInstagramComments] Failed to poll integration",
        )
      }
    }
  } catch (err) {
    logger.error({ err }, "[PollInstagramComments] Failed to poll comments")
  }
}
