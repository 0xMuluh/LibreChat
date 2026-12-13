import type { ClientSession, Model } from 'mongoose';
import type { IConversation, IMessage } from '~/types';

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
   * cells carry no deadline of their own. A release sets none back; the next write does.
   */
  holdConversationRetention: (conversationId: string, held: boolean) => Promise<void>;
}

export function createRetentionHoldMethods(
  mongoose: typeof import('mongoose'),
): RetentionHoldMethods {
  async function holdConversationRetention(conversationId: string, held: boolean) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    if (!held) {
      await Conversation.updateMany(
        { conversationId },
        { $unset: { retentionHeld: 1 } },
        { timestamps: false },
      );
      return;
    }
    await Conversation.updateMany(
      { conversationId },
      { $set: { retentionHeld: true }, $unset: { expiredAt: 1, retentionDeadline: 1 } },
      { timestamps: false },
    );
    await (mongoose.models.Message as Model<IMessage>).updateMany(
      { conversationId, expiredAt: { $ne: null } },
      { $unset: { expiredAt: 1 } },
      { timestamps: false },
    );
  }

  return { holdConversationRetention };
}
