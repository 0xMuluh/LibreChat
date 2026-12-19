import { memo } from 'react';
import { isError } from '@librechat/chat';
import { clickHouseToolInfo } from '@librechat/chat/clickhouse';
import { Part as ChatPart, extendPartRenderers, partRenderers } from '@librechat/chat/components';
import type { StoredContentPart, TAttachment } from 'librechat-data-provider';
import type { PartRenderers, ToolRenderer } from '@librechat/chat/components';
import { NoteToolCall, isNoteToolCall } from '~/components/Notes/ToolCall';
/** Registers the key dialog and recovery actions an error part draws through the host. */
import '~/components/Messages/Content/Error/register';
import useAskAnswerMode from '~/hooks/Input/useAskAnswerMode';
import { useChatApprovalHost } from './ApprovalContext';
import { setAppApprovalHooks } from './Parts/slots';
import './toolCallSlots';

/** A paused question or tool call resumes through the chat's approval host, and a question can
 *  move into this app's composer. */
setAppApprovalHooks({
  useApprovalResumeHost: useChatApprovalHost,
  useAskAnswerMode,
});

const packageRenderers = partRenderers();

/**
 * OmicsBase: an agent's R cell draws as a note cell. In flight follows the generic card's rule
 * (`resolveToolCallPhase`), read from the reported progress.
 */
const renderNoteCell: ToolRenderer = (props) => {
  const { toolCall, toolCallId, isSubmitting } = props;
  const output = toolCall.output ?? '';
  const running =
    toolCall.runStepStatus == null &&
    !isError(output) &&
    isSubmitting &&
    (toolCall.progress ?? 0.1) < 1;
  return (
    <NoteToolCall
      name={toolCall.name || ''}
      args={toolCall.args ?? ''}
      output={output}
      running={running}
      toolCallId={toolCallId}
      fallback={packageRenderers.defaultTool(props)}
    />
  );
};

/** The chat package's renderers: this app draws every part with them, the tools of a ClickHouse
 *  server with the package's card for them, and OmicsBase's note cells. */
export const renderers: PartRenderers = extendPartRenderers({
  matchToolInfo: clickHouseToolInfo(),
  matchTool: (toolCall) =>
    isNoteToolCall(toolCall.name ?? '') ? renderNoteCell : packageRenderers.matchTool?.(toolCall),
});

type PartProps = {
  part?: StoredContentPart;
  isLast?: boolean;
  isSubmitting: boolean;
  showCursor: boolean;
  isCreatedByUser: boolean;
  attachments?: TAttachment[];
  hideAttachments?: boolean;
  onToolExpand?: () => void;
};

/** One content part, drawn with the chat package's renderers. */
const Part = memo(function Part(props: PartProps) {
  return <ChatPart {...props} renderers={renderers} />;
});
Part.displayName = 'Part';

export default Part;
