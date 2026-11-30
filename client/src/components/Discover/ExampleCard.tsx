import { memo } from 'react';
import type { DiscoverExample } from '~/data-provider';
import { exampleCoverUrl, exampleShareUrl } from '~/data-provider';
import Placeholder from './Placeholder';
import { useLocalize } from '~/hooks';

function ExampleCard({ example }: { example: DiscoverExample }) {
  const localize = useLocalize();
  const meta = [example.dataset, example.source].filter(Boolean).join(' · ');
  return (
    <a
      href={exampleShareUrl(example)}
      className="group border-border-light bg-surface-primary hover:border-border-heavy focus-visible:ring-ring-primary flex flex-col overflow-hidden rounded-xl border text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
    >
      <div className="border-border-light relative aspect-video border-b bg-white">
        {example.hasCover ? (
          <img
            src={exampleCoverUrl(example)}
            alt=""
            loading="lazy"
            className="absolute inset-1.5 h-[calc(100%-0.75rem)] w-[calc(100%-0.75rem)] object-contain"
          />
        ) : (
          <div className="bg-surface-secondary h-full p-3">
            <Placeholder seed={example.shareId} />
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-1.5 px-3.5 pt-3 pb-3.5">
        <span className="text-text-primary text-sm font-semibold">{example.title}</span>
        {example.summary && (
          <span className="text-text-secondary flex-1 text-[13px] leading-snug">
            {example.summary}
          </span>
        )}
        <span className="mt-1 flex items-center justify-between gap-2">
          <span className="text-text-tertiary truncate font-mono text-xs" title={meta}>
            {meta || example.field}
          </span>
          <span className="bg-surface-tertiary text-accent-primary group-hover:bg-surface-active-alt flex-none rounded-full px-2.5 py-0.5 text-xs font-medium">
            {localize(
              example.mode === 'reports' ? 'com_discover_read_report' : 'com_discover_explore',
            )}
          </span>
        </span>
      </div>
    </a>
  );
}

export default memo(ExampleCard);
