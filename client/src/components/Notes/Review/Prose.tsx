import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import type { ReactNode } from 'react';
import { safeLink } from './text';

/** Opens in a new tab; an address that is not https leaves only its text. */
export function SafeLink({ href, children }: { href?: string | null; children?: ReactNode }) {
  const address = safeLink(href);
  return address ? (
    <a
      href={address}
      target="_blank"
      rel="noopener noreferrer"
      className="text-link hover:text-link-hover break-words underline underline-offset-2"
    >
      {children}
    </a>
  ) : (
    <>{children}</>
  );
}

/** The title of a comment: plain text, with the parts between backticks as code. */
export function Title({ text }: { text: string }) {
  return (
    <>
      {text.split(/`([^`]+)`/).map((part, index) =>
        index % 2 ? (
          <code key={index} className="bg-surface-tertiary rounded px-1 font-mono text-xs">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

const ELEMENTS = ['p', 'em', 'strong', 'code', 'pre', 'ul', 'ol', 'li', 'a'];

/** What a comment says: simple markdown without HTML, images or headings. */
const Prose = memo(function Prose({ text }: { text: string }) {
  return (
    <div className="[&_code]:bg-surface-tertiary space-y-2 break-words [&_code]:rounded [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs [&_ol]:list-decimal [&_ol]:ps-5 [&_pre]:overflow-x-auto [&_ul]:list-disc [&_ul]:ps-5">
      <ReactMarkdown
        skipHtml
        unwrapDisallowed
        allowedElements={ELEMENTS}
        components={{ a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink> }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export default Prose;
