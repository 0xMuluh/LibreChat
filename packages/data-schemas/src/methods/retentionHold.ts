import { RetentionMode } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { AppConfig, IConversation, IMessage } from '~/types';
import { createChatExpirationDate } from '~/utils/tempChatRetention';
import { refreshChatProjectStatsForUser } from './chatProjectStats';

/** Whether an add-on is loaded that may hold retention. Until one is, no write reads a hold. */
let holdsEnabled = false;

/** Lets writes read retention holds. The add-on loader calls it once an add-on is loaded. */
export function enableRetentionHolds(): void {
  holdsEnabled = true;
}

/** Whether an add-on holds the conversation's retention, so no deadline may be set on it. */
export async function isRetentionHeld(
  mongoose: typeof import('mongoose'),
  conversationId: string | undefined,
  session?: ClientSession,
): Promise<boolean> {
  if (!holdsEnabled || !conversationId) {
    return false;
  }
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const held = await Conversation.exists({ conversationId, retentionHeld: true }).session(
    session ?? null,
  );
  return held != null;
}

export interface RetentionHoldMethods {
  /**
   * Holds or releases a conversation's retention. While held, writes set no `expiredAt` on the
   * conversation or its messages, and holding it clears the deadlines already set. The note's
   * cells carry no deadline of their own. Under forced temporary retention the next write after
   * a release gives the conversation and every message a deadline again. Under `ALL` the release
   * itself does, by the owner's `interfaceConfig`, since there each write stamps only its own row.
   */
  holdConversationRetention: (
    conversationId: string,
    held: boolean,
    interfaceConfig?: AppConfig['interfaceConfig'],
  ) => Promise<void>;
}

export function createRetentionHoldMethods(
  mongoose: typeof import('mongoose'),
): RetentionHoldMethods {
  async function holdConversationRetention(
    conversationId: string,
    held: boolean,
    interfaceConfig?: AppConfig['interfaceConfig'],
  ) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Message = mongoose.models.Message as Model<IMessage>;
    if (!held) {
      await Conversation.updateMany(
        { conversationId },
        { $unset: { retentionHeld: 1 } },
        { timestamps: false },
      );
      if (interfaceConfig?.retentionMode !== RetentionMode.ALL) {
        return;
      }
      const conversation = await Conversation.findOne({ conversationId })
        .select('user isTemporary expiredAt chatProjectId')
        .lean();
      if (!conversation) {
        return;
      }
      const expiredAt =
        conversation.expiredAt ??
        createChatExpirationDate(interfaceConfig, conversation.isTemporary === true);
      const scope = { conversationId, user: conversation.user, expiredAt: null };
      await Conversation.updateOne(scope, { $set: { expiredAt } }, { timestamps: false });
      await Message.updateMany(scope, { $set: { expiredAt } }, { timestamps: false });
      /** The project counts its chats again when the next deadline it knows of passes. */
      if (conversation.user && conversation.chatProjectId) {
        await refreshChatProjectStatsForUser(
          mongoose,
          conversation.user,
          conversation.chatProjectId,
          { timestamps: false },
        );
      }
      return;
    }
    /** Without `retentionAligned`, the next forced stamp re-aligns the chat and every message. */
    await Conversation.updateMany(
      { conversationId },
      {
        $set: { retentionHeld: true },
        $unset: { expiredAt: 1, retentionDeadline: 1, retentionAligned: 1 },
      },
      { timestamps: false },
    );
    await Message.updateMany(
      { conversationId, expiredAt: { $ne: null } },
      { $unset: { expiredAt: 1 } },
      { timestamps: false },
    );
  }

  return { holdConversationRetention };
}
