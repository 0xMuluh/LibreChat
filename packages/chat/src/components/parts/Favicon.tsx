import { cn } from '@librechat/client';
import type { ValidSource } from 'librechat-data-provider';
import { getCleanDomain } from './sources';

/**
 * The sign of a site a search read or a citation points at: its first letter. Loading the site's
 * own icon would tell the site, or an icon service, what the reader is looking at.
 */
export default function Favicon({
  domain,
  className = '',
}: {
  domain: string;
  className?: string;
}): React.JSX.Element {
  return (
    <svg
      role="img"
      aria-label={domain}
      viewBox="0 0 16 16"
      className={cn(
        'bg-text-secondary/15 text-text-secondary size-4 shrink-0 rounded-full select-none',
        className,
      )}
    >
      <text
        x="8"
        y="8"
        fontSize="11"
        fontWeight="600"
        fill="currentColor"
        textAnchor="middle"
        dominantBaseline="central"
      >
        {domain.charAt(0).toUpperCase()}
      </text>
    </svg>
  );
}

/**
 * The icons of a few sources for a row that names how many sites were read. `start` and `end` pick
 * the sources to show; a negative `start` takes the last ones.
 */
export function StackedFavicons({
  sources,
  start = 0,
  end = 3,
}: {
  sources: ValidSource[];
  start?: number;
  end?: number;
}): React.JSX.Element {
  const shown = start < 0 ? sources.slice(start) : sources.slice(start, end);
  return (
    <div className="flex gap-0.5">
      {shown.map((source, i) => (
        <Favicon key={`icon-${i}`} domain={getCleanDomain(source.link)} />
      ))}
    </div>
  );
}
