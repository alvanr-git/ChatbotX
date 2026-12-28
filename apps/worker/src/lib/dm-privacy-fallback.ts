import {
  conversationService,
  messageService,
  queueMessageCreatedEvent,
} from "@chatbotx.io/business"
import type {
  ContactInboxModel,
  ConversationModel,
} from "@chatbotx.io/database/types"
import { casStore } from "@chatbotx.io/redis"
import {
  ChannelError,
  ChannelErrorCategory,
  type ChannelErrorReason,
  isAccountSendBlocked,
} from "@chatbotx.io/sdk"
import { ChatJobAction, chatQueue } from "@chatbotx.io/worker-config"
import { logger } from "./logger"

export const DEFAULT_DM_PRIVACY_FALLBACK_WHATSAPP = "9049 7018"

const DM_PRIVACY_FALLBACK_DELAY_MS = 3000
const DM_PRIVACY_FALLBACK_DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000

const COMMENT_FALLBACK_CHANNELS = new Set([
  "instagram",
  "instagramFacebook",
  "messenger",
  "tiktok",
])

/**
 * Provider subcodes indicating a recipient's DM/message-request privacy
 * settings or opt-out prevent sending a DM (Meta Instagram & Messenger APIs).
 */
const DM_PRIVACY_RESTRICTION_SUBCODES = new Set([
  1_545_041, // User opted out of messages
  2_018_108, // Person cannot receive messages right now
  2_018_278, // Recipient cannot receive messages due to privacy/consent
  2_534_014, // IG: user not eligible / restricted from receiving message
  2_534_022, // IG: account does not allow message requests / private reply refused
  2_534_068, // IG: user cannot receive messages due to privacy/consent settings
])

/** Subcodes that must never be mistaken for user DM privacy restrictions. */
const NON_PRIVACY_SUBCODES = new Set([
  2_018_028, // 24-hour messaging window expired
  2_534_029, // Account policy blocked (our own business account)
  2_534_037, // Not thread owner (handover protocol)
])

const NON_PRIVACY_CATEGORIES = new Set<string>([
  ChannelErrorCategory.AUTH_FAILED,
  ChannelErrorCategory.RATE_LIMITED,
  ChannelErrorCategory.NETWORK_ERROR,
  ChannelErrorCategory.QUOTA_EXCEEDED,
])

const DM_PRIVACY_MESSAGE_PATTERNS: readonly RegExp[] = [
  /don'?t allow new message requests/i,
  /doesn'?t allow new message requests/i,
  /can'?t receive (your )?messages?/i,
  /cannot receive (your )?messages?/i,
  /privacy settings/i,
  /not (eligible|allowed) to receive messages/i,
  /can'?t message this (account|user)/i,
  /cannot message this (account|user)/i,
  /opted out of messages/i,
  /this person isn'?t available/i,
]

export function buildDmPrivacyFallbackReplyText(
  whatsappNumber?: string,
): string {
  const customReply = process.env.DM_PRIVACY_FALLBACK_REPLY_TEXT?.trim()
  if (customReply) {
    return customReply
  }
  const number =
    whatsappNumber?.trim() ||
    process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER?.trim() ||
    DEFAULT_DM_PRIVACY_FALLBACK_WHATSAPP
  return `Hi, we can't message you due to your privacy settings, please dm us instead or whatsapp us at ${number}`
}

type ErrorShape = {
  category?: string
  code?: string | number
  subCode?: string | number | null
  reason?: string
  message: string
}

function readStringOrNumber(value: unknown): string | number | undefined {
  return typeof value === "number" || typeof value === "string"
    ? value
    : undefined
}

function readErrorMessage(
  record: Record<string, unknown>,
  error: unknown,
): string {
  if (typeof record.message === "string") {
    return record.message
  }
  if (error instanceof Error) {
    return error.message
  }
  return ""
}

function extractErrorShape(rawError: unknown): ErrorShape | null {
  if (!rawError) {
    return null
  }
  const error = rawError
  if (error instanceof ChannelError) {
    return {
      category: error.category,
      code: error.code,
      subCode: error.subCode,
      reason: error.reason,
      message: error.message,
    }
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>
    return {
      category:
        typeof record.category === "string" ? record.category : undefined,
      code: readStringOrNumber(record.code),
      subCode:
        readStringOrNumber(record.subCode) ??
        readStringOrNumber(record.subcode) ??
        null,
      reason: typeof record.reason === "string" ? record.reason : undefined,
      message: readErrorMessage(record, error),
    }
  }
  if (typeof error === "string") {
    return { message: error }
  }
  return null
}

/**
 * Returns true when a DM / private-reply failure indicates the recipient cannot
 * be messaged due to DM privacy settings, message-request restrictions, or user
 * opt-out/block. Explicitly excludes token/auth errors, rate limits, 24h window
 * expiry, handover refusals, and business-account policy blocks.
 */
export function isDmPrivacyRestrictionError(rawError: unknown): boolean {
  const shape = extractErrorShape(rawError)
  if (!shape) {
    return false
  }

  if (
    isAccountSendBlocked({
      category: shape.category,
      reason: shape.reason as ChannelErrorReason | undefined,
    })
  ) {
    return false
  }

  if (shape.category && NON_PRIVACY_CATEGORIES.has(shape.category)) {
    return false
  }

  const numericSubCode =
    shape.subCode !== null && shape.subCode !== undefined
      ? Number(shape.subCode)
      : Number.NaN
  if (!Number.isNaN(numericSubCode)) {
    if (NON_PRIVACY_SUBCODES.has(numericSubCode)) {
      return false
    }
    if (DM_PRIVACY_RESTRICTION_SUBCODES.has(numericSubCode)) {
      return true
    }
  }

  if (shape.category === ChannelErrorCategory.USER_BLOCKED) {
    return true
  }

  if (Number(shape.code) === 551) {
    return true
  }

  return DM_PRIVACY_MESSAGE_PATTERNS.some((pattern) =>
    pattern.test(shape.message),
  )
}

const dedupKey = (workspaceId: string, commentId: string): string =>
  `comment:dm-privacy-fallback:${workspaceId}:${commentId}`

async function claimFallbackSlot(
  workspaceId: string,
  commentId: string,
): Promise<boolean> {
  try {
    return await casStore.setIfAbsent(
      dedupKey(workspaceId, commentId),
      1,
      DM_PRIVACY_FALLBACK_DEDUP_TTL_MS,
    )
  } catch (err) {
    logger.warn(
      { err, workspaceId, commentId },
      "DM privacy fallback dedup guard unavailable; relying on BullMQ jobId",
    )
    return true
  }
}

/**
 * When a comment-triggered private DM fails because the recipient's privacy
 * settings block DMs / message requests, posts a single public reply under the
 * initial comment trigger asking them to DM or WhatsApp us instead.
 *
 * Best-effort and idempotent per `(workspaceId, commentId)`: never throws so it
 * can safely run inside error-handling paths without affecting error logs or
 * comment-automation dedup bookkeeping.
 */
export async function maybeReplyPubliclyOnDmPrivacyFailure(props: {
  error: unknown
  workspaceId: string
  commentId: string | null | undefined
  sourceCommentConversationId: string | null | undefined
  contactInbox: ContactInboxModel | null | undefined
  parentMessageId?: string | null
  parentMessageCreatedAt?: Date | null
}): Promise<boolean> {
  if (!isDmPrivacyRestrictionError(props.error)) {
    return false
  }
  if (
    !(
      props.commentId &&
      props.sourceCommentConversationId &&
      props.contactInbox
    )
  ) {
    return false
  }
  if (!COMMENT_FALLBACK_CHANNELS.has(props.contactInbox.channel)) {
    return false
  }

  try {
    const claimed = await claimFallbackSlot(props.workspaceId, props.commentId)
    if (!claimed) {
      return false
    }

    const text = buildDmPrivacyFallbackReplyText()
    const message = await messageService.create({
      conversationId: props.sourceCommentConversationId,
      contactInboxId: props.contactInbox.id,
      workspaceId: props.workspaceId,
      messageType: "outgoing" as const,
      contentType: "text" as const,
      senderType: "bot" as const,
      text,
      type: "comment" as const,
      contentAttributes: {
        replyToCommentId: props.commentId,
        dmPrivacyFallback: true,
      },
      parentId: props.parentMessageId ?? null,
      createdAt: new Date(),
    })

    const conversation = await conversationService.findBy({
      where: {
        id: props.sourceCommentConversationId,
        workspaceId: props.workspaceId,
      },
    })
    queueMessageCreatedEvent(props.workspaceId, message, conversation)

    await chatQueue.add(
      ChatJobAction.sendChannelMessage,
      {
        type: ChatJobAction.sendChannelMessage,
        data: {
          conversation: {
            id: props.sourceCommentConversationId,
            workspaceId: props.workspaceId,
          } as ConversationModel,
          contactInbox: props.contactInbox,
          message: {
            ...message,
            parentCreatedAt: props.parentMessageCreatedAt ?? null,
          },
        },
      },
      {
        delay: DM_PRIVACY_FALLBACK_DELAY_MS,
        attempts: 1,
        jobId: `dm-privacy-fallback-${props.workspaceId}-${props.commentId}`,
      },
    )

    logger.info(
      {
        workspaceId: props.workspaceId,
        commentId: props.commentId,
        channel: props.contactInbox.channel,
      },
      "Queued public comment fallback reply after DM privacy restriction failure",
    )
    return true
  } catch (err) {
    logger.warn(
      {
        err,
        workspaceId: props.workspaceId,
        commentId: props.commentId,
      },
      "Failed to enqueue public comment fallback reply for DM privacy restriction",
    )
    return false
  }
}
