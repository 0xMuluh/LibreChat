import { memo } from 'react';
import { isError } from '@librechat/chat';
import { clickHouseToolInfo } from '@librechat/chat/clickhouse';
import { Part as ChatPart, extendPartRenderers, partRenderers } from '@librechat/chat/components';
import type { StoredContentPart, TAttachment } from 'librechat-data-provider';
import type { PartRenderers, ToolRenderer } from '@librechat/chat/components';
import { NoteToolCall, isNoteToolCall } from '~/components/Notes/ToolCall';
import { ReviewToolCall } from '~/components/Notes/Review/ToolCard';
import { isReviewToolCall } from '~/components/Notes/Review/text';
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

/** In flight follows the generic card's rule (`resolveToolCallPhase`), read from the progress. */
const isRunning = ({ toolCall, isSubmitting }: Parameters<ToolRenderer>[0]): boolean =>
  toolCall.runStepStatus == null &&
  !isError(toolCall.output ?? '') &&
  isSubmitting &&
  (toolCall.progress ?? 0.1) < 1;

/** OmicsBase: an agent's R cell draws as a note cell. */
const renderNoteCell: ToolRenderer = (props) => {
  const { toolCall, toolCallId } = props;
  return (
    <NoteToolCall
      name={toolCall.name || ''}
      args={toolCall.args ?? ''}
      output={toolCall.output ?? ''}
      running={isRunning(props)}
      toolCallId={toolCallId}
      fallback={packageRenderers.defaultTool(props)}
    />
  );
};

/** OmicsBase: a code review the agent starts or comments on draws as a card that opens it. */
const renderReview: ToolRenderer = (props) => (
  <ReviewToolCall
    name={props.toolCall.name ?? ''}
    args={props.toolCall.args}
    output={props.toolCall.output}
    running={isRunning(props)}
    fallback={packageRenderers.defaultTool(props)}
  />
);

/** The chat package's renderers: this app draws every part with them, the tools of a ClickHouse
 *  server with the package's card for them, and OmicsBase's note cells and code reviews. */
export const renderers: PartRenderers = extendPartRenderers({
  matchToolInfo: clickHouseToolInfo(),
  matchTool: (toolCall) => {
    if (isNoteToolCall(toolCall.name ?? '')) {
      return renderNoteCell;
    }
    return isReviewToolCall(toolCall.name) ? renderReview : packageRenderers.matchTool?.(toolCall);
  },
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
