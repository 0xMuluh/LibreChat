import { useQuery } from '@tanstack/react-query';
import { TooltipAnchor } from '@librechat/client';
import { ContentTypes } from 'librechat-data-provider';
import type { NotePaper } from '~/data-provider/Notes/notesCellsApi';
import { noteCellsApi } from '~/data-provider/Notes/notesCellsApi';
import { useLocalize } from '~/hooks';

const linkClass =
  'rounded underline decoration-dotted underline-offset-2 hover:text-text-primary focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-heavy';

/** A DOI, PMID or PMCID somewhere in the text; only then is the reply worth checking. */
const CITATION_ID =
  /\b10\.\d{4,9}\/\S+|\bPMID\s*:?\s*\d{4,9}|pubmed\.ncbi\.nlm\.nih\.gov\/\d|\bPMC\d{4,9}\b/i;

/** A message's content parts; only the text parts are read. */
type ReplyParts = ReadonlyArray<{ type?: string } | undefined>;

/** Whether a reply cites a DOI, PMID or PMCID; only then does it get a Papers row. */
export function citesPapers(content?: ReplyParts): boolean {
  return CITATION_ID.test(replyText(content));
}

export function replyText(content?: ReplyParts): string {
  return (content ?? [])
    .map((part) => {
      if (part?.type !== ContentTypes.TEXT) {
        return '';
      }
      const text = (part as { text?: string | { value?: string } }).text;
      return typeof text === 'string' ? text : (text?.value ?? '');
    })
    .join('\n');
}

function paperLabel(paper: NotePaper): string {
  const first = paper.authors
    .split(',')[0]
    ?.replace(/ et al\.$/, '')
    .trim();
  const many = paper.authors.includes(',');
  return [first ? `${first}${many ? ' et al.' : ''}` : paper.title, paper.year]
    .filter(Boolean)
    .join(' ');
}

/**
 * One muted line under a reply in a note: the papers it cites that a literature search in
 * this note returned, and any identifier no search returned. Mount it only for replies that
 * cite (`citesPapers`).
 */
export function PaperRefs({
  conversationId,
  messageId,
}: {
  conversationId?: string | null;
  messageId: string;
}) {
  const localize = useLocalize();
  const { data } = useQuery(
    ['notePaperRefs', conversationId, messageId],
    () => noteCellsApi.getCitations(conversationId as string, messageId),
    { enabled: !!conversationId, retry: 2, retryDelay: 1500, staleTime: Infinity },
  );

  if (!data || (data.matched.length === 0 && data.unmatched.length === 0)) {
    return null;
  }
  const notFound = data.unmatched
    .map((item) => (item.kind === 'pmid' ? `PMID ${item.value}` : item.value))
    .join(', ');

  return (
    <div className="text-2xs text-text-tertiary mt-2.5" data-testid="note-paper-refs">
      {data.matched.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <TooltipAnchor
            description={localize('com_ui_note_papers_tooltip')}
            render={<span>{localize('com_ui_note_papers')}</span>}
          />
          {data.matched.map((paper, index) => (
            <span key={paper.doi || paper.pmid || paper.url}>
              <a
                href={paper.url}
                target="_blank"
                rel="noreferrer"
                title={paper.title}
                className={linkClass}
              >
                {paperLabel(paper)}
              </a>
              {paper.preprint && ` (${localize('com_ui_note_paper_preprint')})`}
              {index < data.matched.length - 1 && ','}
            </span>
          ))}
        </div>
      )}
      {notFound && (
        <TooltipAnchor
          description={localize('com_ui_note_papers_not_found_tooltip')}
          render={
            <div className="text-text-warning mt-0.5">
              {localize('com_ui_note_papers_not_found', { 0: notFound })}
            </div>
          }
        />
      )}
    </div>
  );
}
