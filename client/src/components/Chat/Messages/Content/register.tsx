import { contentPartsRenderer } from '@librechat/chat/components';
import type { ContentPartsSlotProps } from '@librechat/chat/react';
import { PaperRefs, citesPapers } from '~/components/Notes/PaperRefs';
import { setAppContentParts } from './Parts/slots';
import { contentSlots } from './ContentParts';

const renderContentParts = contentPartsRenderer(contentSlots);

/**
 * Fills the parts host's content slot with the chat package's renderer and this app's slots.
 * OmicsBase: a finished reply that cites papers lists them under its content.
 */
setAppContentParts((props: ContentPartsSlotProps) => (
  <>
    {renderContentParts(props)}
    {!props.edit &&
      !props.isCreatedByUser &&
      !(props.isSubmitting && props.isLast) &&
      citesPapers(props.content) && (
        <PaperRefs conversationId={props.conversationId} messageId={props.messageId} />
      )}
  </>
));
