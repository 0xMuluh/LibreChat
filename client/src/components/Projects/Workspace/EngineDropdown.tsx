import React from 'react';
import { TooltipAnchor } from '@librechat/client';
import { cn } from '~/utils';
import { AgentEngineKey } from './types';
import { AGENT_ENGINES } from './engines';

interface EngineDropdownProps {
  selectedEngine: AgentEngineKey;
  isOpen: boolean;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onSelectEngine: (engineKey: AgentEngineKey) => void;
  isLaunching: boolean;
}

export default function EngineDropdown({
  selectedEngine,
  isOpen,
  setIsOpen,
  onSelectEngine,
  isLaunching,
}: EngineDropdownProps) {
  const currentEngine = AGENT_ENGINES.find((e) => e.key === selectedEngine) || AGENT_ENGINES[0];
  const CurrentIcon = currentEngine.icon;

  return (
    <div className="relative">
      <TooltipAnchor
        description={`Agent: ${currentEngine.name}`}
        render={
          <button
            type="button"
            onClick={() => setIsOpen((prev) => !prev)}
            className={cn(
              'border-border-light bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary flex h-7 items-center gap-1 rounded-lg border px-1.5 shadow-xs transition-colors',
              isOpen && 'border-primary/40 bg-surface-hover text-text-primary',
            )}
            aria-label={`Agent: ${currentEngine.name}`}
          >
            <CurrentIcon size={15} className="text-primary shrink-0" />
            <span className="text-text-tertiary text-[9px]">▾</span>
          </button>
        }
      />

      {isOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />
          <div className="border-border-light bg-surface-primary absolute top-full right-0 z-50 mt-1.5 w-56 rounded-xl border p-1.5 shadow-xl">
            <div className="text-text-tertiary px-2.5 py-1 text-[11px] font-semibold tracking-wider uppercase">
              Switch Agent Engine
            </div>
            <div className="space-y-1">
              {AGENT_ENGINES.map((engine) => {
                const Icon = engine.icon;
                const isActive = selectedEngine === engine.key;
                return (
                  <button
                    key={engine.key}
                    type="button"
                    disabled={isLaunching}
                    onClick={() => {
                      setIsOpen(false);
                      onSelectEngine(engine.key);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg p-2 text-left transition-colors',
                      isActive
                        ? 'bg-surface-secondary text-text-primary font-medium'
                        : 'hover:bg-surface-hover text-text-secondary hover:text-text-primary',
                    )}
                  >
                    <div className="border-border-light bg-surface-primary text-text-primary flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border">
                      <Icon size={16} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-text-primary text-xs font-medium">{engine.name}</div>
                      <p className="text-text-tertiary mt-0.5 text-[10px]">{engine.provider}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
