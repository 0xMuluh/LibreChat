import React from 'react';
import { History, CheckCircle2, Plus } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import { cn } from '~/utils';
import { ProjectSessionOption } from './types';

interface ThreadDropdownProps {
  conversationId: string | null;
  projectConversations: ProjectSessionOption[];
  isOpen: boolean;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onSelectConversation: (conversationId: string) => void;
  onNewThread: () => void;
  isLaunching: boolean;
}

export default function ThreadDropdown({
  conversationId,
  projectConversations,
  isOpen,
  setIsOpen,
  onSelectConversation,
  onNewThread,
  isLaunching,
}: ThreadDropdownProps) {
  const activeSession = projectConversations.find((c) => c.conversation_id === conversationId);
  const activeTitle =
    activeSession?.title ||
    (conversationId ? `Conversation ${conversationId.slice(0, 5)}` : 'Select Thread');

  return (
    <div className="relative">
      <TooltipAnchor
        description="Switch or view agent threads"
        render={
          <button
            type="button"
            onClick={() => setIsOpen((prev) => !prev)}
            className={cn(
              'border-border-light bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary flex h-7 items-center gap-1.5 rounded-lg border px-2 shadow-xs transition-colors',
              isOpen && 'border-primary/40 bg-surface-hover text-text-primary',
            )}
            aria-label="Switch agent thread"
          >
            <History size={13} className="text-text-secondary shrink-0" />
            <span className="text-text-primary max-w-[100px] truncate text-xs font-medium sm:max-w-[150px]">
              {activeTitle}
            </span>
            <span className="text-text-tertiary text-[9px]">▾</span>
          </button>
        }
      />

      {isOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />
          <div className="border-border-light bg-surface-primary absolute top-full right-0 z-50 mt-1.5 w-72 rounded-xl border p-1.5 shadow-xl">
            <div className="text-text-tertiary flex items-center justify-between px-2.5 py-1 text-[11px] font-semibold tracking-wider uppercase">
              <span>Agent Threads</span>
              <span className="text-text-tertiary text-[10px] font-normal">
                {projectConversations.length} total
              </span>
            </div>

            <div className="max-h-60 space-y-1 overflow-y-auto">
              {projectConversations.length === 0 ? (
                <div className="text-text-tertiary px-3 py-4 text-center text-xs">
                  No threads found for this project
                </div>
              ) : (
                projectConversations.map((convo) => {
                  const isActive = convo.conversation_id === conversationId;
                  return (
                    <button
                      key={convo.conversation_id}
                      type="button"
                      onClick={() => {
                        setIsOpen(false);
                        onSelectConversation(convo.conversation_id);
                      }}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-lg p-2 text-left transition-colors',
                        isActive
                          ? 'bg-surface-secondary text-text-primary font-medium'
                          : 'hover:bg-surface-hover text-text-secondary hover:text-text-primary',
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-text-primary truncate text-xs font-medium">
                          {convo.title}
                        </div>
                        <div className="text-text-tertiary mt-0.5 flex items-center gap-2 text-[10px]">
                          <span className="text-text-tertiary text-[9px] font-semibold tracking-wider uppercase">
                            {convo.agent_engine || 'openhands'}
                          </span>
                          {convo.event_count > 0 ? (
                            <>
                              <span>•</span>
                              <span className="font-medium text-emerald-500">
                                {convo.event_count} events
                              </span>
                            </>
                          ) : (
                            <>
                              <span>•</span>
                              <span className="text-text-tertiary">New</span>
                            </>
                          )}
                        </div>
                      </div>
                      {isActive && <CheckCircle2 className="text-primary h-3.5 w-3.5 shrink-0" />}
                    </button>
                  );
                })
              )}
            </div>

            <div className="border-border-light mt-1 border-t pt-1">
              <button
                type="button"
                disabled={isLaunching}
                onClick={() => {
                  setIsOpen(false);
                  onNewThread();
                }}
                className="text-primary hover:bg-surface-hover flex w-full items-center gap-2 rounded-lg p-2 text-left text-xs font-medium transition-colors"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New Agent Thread</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
