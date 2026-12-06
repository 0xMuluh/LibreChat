import { memo } from 'react';
import { PermissionTypes, Permissions, engineRunFile } from 'librechat-data-provider';
import { markdownElements, markdownPreviewElements } from '@librechat/chat/components';
import type { MarkdownCodeBlockProps } from '@librechat/chat/react';
import type { ElementType, ReactNode } from 'react';
import Mermaid, { MermaidErrorBoundary } from '~/components/Messages/Content/Mermaid';
import CodeBlock from '~/components/Messages/Content/CodeBlock';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useLocalize } from '~/hooks';
import { setAppMarkdownSlots } from './Parts/slots';
import LogLink from './Parts/LogLink';

type BlockProps = Omit<MarkdownCodeBlockProps, 'executable'>;

/** A reply's code block: it can run where the user's role may run code. */
function ExecutableCodeBlock(props: BlockProps) {
  const canRunCode = useHasAccess({
    permissionType: PermissionTypes.RUN_CODE,
    permission: Permissions.USE,
  });
  return <CodeBlock {...props} allowExecution={canRunCode} />;
}

setAppMarkdownSlots({
  renderFileLink: ({ children, ...props }) => <LogLink {...props}>{children}</LogLink>,
  renderCodeBlock: ({ executable, ...props }) =>
    executable ? (
      <ExecutableCodeBlock {...props} />
    ) : (
      <CodeBlock {...props} allowExecution={false} />
    ),
  renderMermaid: ({ code, id, guarded }) =>
    guarded ? (
      <MermaidErrorBoundary code={code}>
        <Mermaid id={id}>{code}</Mermaid>
      </MermaidErrorBoundary>
    ) : (
      <Mermaid>{code}</Mermaid>
    ),
});

/** The chat package's markdown elements, named as this app's renderers import them. Importing
 *  them from here is what registers the slots above. */
export const code: ElementType = markdownElements.code;
export const codeNoExecution: ElementType = markdownPreviewElements.code;
const PackageAnchor = markdownElements.a;
const PackageImage = markdownElements.img;

/** OmicsBase: older replies link plots and tables at the notes engine, which readers cannot open;
 *  their cells show them, so such a link keeps only its text. */
export const a: ElementType = memo(function NoteAnchor(props: {
  href: string;
  children: ReactNode;
}) {
  if (engineRunFile(props.href)) {
    return <>{props.children}</>;
  }
  return <PackageAnchor {...props} />;
});
export const p: ElementType = markdownElements.p;
/** OmicsBase: a plot at the notes engine cannot load for readers; its cell already shows it. */
export const img: ElementType = memo(function NoteImage(props: { src?: string }) {
  const localize = useLocalize();
  if (engineRunFile(props.src)) {
    return (
      <span className="text-text-secondary text-sm">{localize('com_ui_note_plot_under_cell')}</span>
    );
  }
  return <PackageImage {...props} />;
});
export const table: ElementType = markdownElements.table;
export const ul: ElementType = markdownElements.ul;
export const ol: ElementType = markdownElements.ol;
export const h1: ElementType = markdownElements.h1;
export const h2: ElementType = markdownElements.h2;
export const h3: ElementType = markdownElements.h3;
export const h4: ElementType = markdownElements.h4;
export const h5: ElementType = markdownElements.h5;
export const h6: ElementType = markdownElements.h6;
export const blockquote: ElementType = markdownElements.blockquote;
