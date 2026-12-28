import {
  ChannelError,
  ChannelErrorCategory,
  ChannelErrorReason,
  toDeliveryError,
} from "@chatbotx.io/sdk"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  setIfAbsent: vi.fn(async () => true),
  messageCreate: vi.fn(async (input: Record<string, unknown>) => ({
    id: "msg-fallback-1",
    ...input,
  })),
  conversationFindBy: vi.fn(async () => ({
    id: "conv-comment-1",
    workspaceId: "ws-1",
  })),
  queueMessageCreatedEvent: vi.fn(),
  chatQueueAdd: vi.fn(async () => undefined),
}))

vi.mock("@chatbotx.io/redis", () => ({
  casStore: {
    setIfAbsent: mocks.setIfAbsent,
  },
}))

vi.mock("@chatbotx.io/business", () => ({
  conversationService: {
    findBy: mocks.conversationFindBy,
  },
  messageService: {
    create: mocks.messageCreate,
  },
  queueMessageCreatedEvent: mocks.queueMessageCreatedEvent,
}))

vi.mock("@chatbotx.io/worker-config", () => ({
  ChatJobAction: {
    sendChannelMessage: "sendChannelMessage",
  },
  chatQueue: {
    add: mocks.chatQueueAdd,
  },
}))

vi.mock("../src/lib/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

import {
  buildDmPrivacyFallbackReplyText,
  DEFAULT_DM_PRIVACY_FALLBACK_WHATSAPP,
  isDmPrivacyRestrictionError,
  maybeReplyPubliclyOnDmPrivacyFailure,
} from "../src/lib/dm-privacy-fallback"

describe("dm-privacy-fallback", () => {
  const originalNumber = process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER
  const originalText = process.env.DM_PRIVACY_FALLBACK_REPLY_TEXT

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.setIfAbsent.mockResolvedValue(true)
    delete process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER
    delete process.env.DM_PRIVACY_FALLBACK_REPLY_TEXT
  })

  afterEach(() => {
    if (originalNumber === undefined) {
      delete process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER
    } else {
      process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER = originalNumber
    }
    if (originalText === undefined) {
      delete process.env.DM_PRIVACY_FALLBACK_REPLY_TEXT
    } else {
      process.env.DM_PRIVACY_FALLBACK_REPLY_TEXT = originalText
    }
  })

  test("builds default reply with Alan Lin's mobile number", () => {
    expect(DEFAULT_DM_PRIVACY_FALLBACK_WHATSAPP).toBe("9049 7018")
    expect(buildDmPrivacyFallbackReplyText()).toBe(
      "Hi, we can't message you due to your privacy settings, please dm us instead or whatsapp us at 9049 7018",
    )
  })

  test("supports env override for WhatsApp number", () => {
    process.env.DM_PRIVACY_FALLBACK_WHATSAPP_NUMBER = "8123 4567"
    expect(buildDmPrivacyFallbackReplyText()).toBe(
      "Hi, we can't message you due to your privacy settings, please dm us instead or whatsapp us at 8123 4567",
    )
  })

  test("detects Instagram/Messenger DM privacy and user-blocked errors", () => {
    expect(
      isDmPrivacyRestrictionError(
        new ChannelError(
          "(#551) This person isn't available at the moment.",
          ChannelErrorCategory.USER_BLOCKED,
          { code: 551 },
        ),
      ),
    ).toBe(true)

    expect(
      isDmPrivacyRestrictionError(
        new ChannelError(
          "This account can't receive your message because they don't allow new message requests from everyone.",
          ChannelErrorCategory.PERMISSION_DENIED,
          { code: 10, subCode: 2_534_022 },
        ),
      ),
    ).toBe(true)

    expect(
      isDmPrivacyRestrictionError(
        toDeliveryError(
          new ChannelError(
            "(#200) User opted out",
            ChannelErrorCategory.USER_BLOCKED,
            { code: 200, subCode: 1_545_041 },
          ),
          { acceptedCount: 0, providerRejected: true },
        ),
      ),
    ).toBe(true)
  })

  test("ignores non-privacy errors (auth, rate limit, policy block, handover, 24h window)", () => {
    expect(
      isDmPrivacyRestrictionError(
        new ChannelError("Token expired", ChannelErrorCategory.AUTH_FAILED, {
          code: 190,
          subCode: 463,
        }),
      ),
    ).toBe(false)

    expect(
      isDmPrivacyRestrictionError(
        new ChannelError("Rate limited", ChannelErrorCategory.RATE_LIMITED, {
          code: 613,
        }),
      ),
    ).toBe(false)

    expect(
      isDmPrivacyRestrictionError(
        new ChannelError(
          "Business blocked",
          ChannelErrorCategory.PAYLOAD_INVALID,
          {
            code: 100,
            subCode: 2_534_029,
            reason: ChannelErrorReason.ACCOUNT_POLICY_BLOCKED,
          },
        ),
      ),
    ).toBe(false)

    expect(
      isDmPrivacyRestrictionError(
        new ChannelError(
          "Not thread owner",
          ChannelErrorCategory.PERMISSION_DENIED,
          { code: 200, subCode: 2_534_037 },
        ),
      ),
    ).toBe(false)

    expect(
      isDmPrivacyRestrictionError(
        new ChannelError(
          "Outside 24h window",
          ChannelErrorCategory.QUOTA_EXCEEDED,
          { code: 10, subCode: 2_018_028 },
        ),
      ),
    ).toBe(false)
  })

  test("enqueues a single public comment reply on DM privacy failure and deduplicates repeats", async () => {
    const contactInbox = {
      id: "ci-1",
      channel: "instagram",
      contactId: "c-1",
      inboxId: "inb-1",
      sourceId: "igsid-1",
    } as never

    const error = new ChannelError(
      "This account can't receive your message because they don't allow new message requests from everyone.",
      ChannelErrorCategory.PERMISSION_DENIED,
      { code: 10, subCode: 2_534_022 },
    )

    const sent = await maybeReplyPubliclyOnDmPrivacyFailure({
      error,
      workspaceId: "ws-1",
      commentId: "comment-123",
      sourceCommentConversationId: "conv-comment-1",
      contactInbox,
      parentMessageId: "msg-comment-1",
    })

    expect(sent).toBe(true)
    expect(mocks.messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-comment-1",
        type: "comment",
        text: "Hi, we can't message you due to your privacy settings, please dm us instead or whatsapp us at 9049 7018",
        contentAttributes: {
          replyToCommentId: "comment-123",
          dmPrivacyFallback: true,
        },
      }),
    )
    expect(mocks.chatQueueAdd).toHaveBeenCalledWith(
      "sendChannelMessage",
      expect.objectContaining({
        type: "sendChannelMessage",
      }),
      expect.objectContaining({
        attempts: 1,
        jobId: "dm-privacy-fallback-ws-1-comment-123",
      }),
    )

    mocks.setIfAbsent.mockResolvedValueOnce(false)
    const sentAgain = await maybeReplyPubliclyOnDmPrivacyFailure({
      error,
      workspaceId: "ws-1",
      commentId: "comment-123",
      sourceCommentConversationId: "conv-comment-1",
      contactInbox,
    })
    expect(sentAgain).toBe(false)
    expect(mocks.chatQueueAdd).toHaveBeenCalledTimes(1)
  })
})
