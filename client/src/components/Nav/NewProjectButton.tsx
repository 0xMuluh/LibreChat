import { useRef, useState } from 'react';
import { FolderPlus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button, TooltipAnchor } from '@librechat/client';
import ProjectCreateDialog from '~/components/Projects/ProjectCreateDialog';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { cn } from '~/utils';

interface NewProjectButtonProps {
  /** Which way the tooltip opens; ignored by the `row` layout, which carries its own label. */
  side?: 'right' | 'bottom';
  /** Mobile dismisses the drawer once the new project opens; the desktop rail stays put. */
  onNavigate?: () => void;
  /** `icon` is the rail's square, `labels` the compact desktop text row, `row` the mobile drawer entry. */
  layout?: 'icon' | 'row' | 'labels';
}

/** Starts a project from the navigation itself, next to New chat, so creating one never
 *  depends on the projects list: that list offers creation only while it is empty, and
 *  afterwards only behind its hover-revealed "All projects" page. Self-gated on the create
 *  permission, so a role without it is left with no gap. */
export default function NewProjectButton({
  side = 'right',
  onNavigate,
  layout = 'icon',
}: NewProjectButtonProps) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { canCreate } = useProjectsAccess();
  const askBeforeLeaving = useAskBeforeLeaving();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  if (!canCreate) {
    return null;
  }

  const label = localize('com_ui_new_project');
  const isRow = layout !== 'icon';

  const button = (
    <Button
      ref={triggerRef}
      type="button"
      variant="nav"
      size={layout === 'labels' ? 'nav-row' : layout}
      className={cn('shrink-0', isRow ? 'w-full justify-start' : 'h-9 w-9')}
      data-testid="nav-new-project-button"
      aria-label={isRow ? undefined : label}
      onClick={() => setOpen(true)}
    >
      <SidebarIcon icon={FolderPlus} className="h-5 w-5 shrink-0" />
      {layout === 'row' ? (
        <span className="text-text-primary min-w-0 truncate text-sm font-medium">{label}</span>
      ) : (
        <span data-sidebar-navigation-label="" aria-hidden={layout === 'icon'}>
          {label}
        </span>
      )}
    </Button>
  );

  return (
    <>
      {layout === 'row' ? (
        button
      ) : (
        <TooltipAnchor
          side={side}
          description={label}
          enabled={layout !== 'labels'}
          render={button}
        />
      )}
      <ProjectCreateDialog
        open={open}
        onOpenChange={setOpen}
        triggerRef={triggerRef}
        onCreated={(project) =>
          askBeforeLeaving(() => {
            navigate(`/projects/${project._id}`);
            onNavigate?.();
          })
        }
      />
    </>
  );
}
