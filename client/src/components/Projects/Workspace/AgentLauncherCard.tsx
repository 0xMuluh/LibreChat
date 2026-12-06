import React from 'react';
import { Layers, Play } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { cn } from '~/utils';
import { AgentEngineKey } from './types';
import { AGENT_ENGINES } from './engines';

interface AgentLauncherCardProps {
  projectId: string;
  selectedEngine: AgentEngineKey;
  setSelectedEngine: (engine: AgentEngineKey) => void;
  onLaunchAgent: () => void;
  isLaunching: boolean;
  workspaceAuthorized: boolean;
}

export default function AgentLauncherCard({
  projectId,
  selectedEngine,
  setSelectedEngine,
  onLaunchAgent,
  isLaunching,
  workspaceAuthorized,
}: AgentLauncherCardProps) {
  const currentEngine = AGENT_ENGINES.find((e) => e.key === selectedEngine) || AGENT_ENGINES[0];

  return (
    <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center">
      <div className="border-border-light bg-surface-primary w-full max-w-2xl rounded-2xl border p-6 text-left shadow-md">
        <div>
          <h2 className="text-text-primary text-base font-semibold">
            Downstream Omics Workspace Agent
          </h2>
          <p className="text-text-secondary text-xs">
            Multi-file Quarto report authoring, live code steering, and Bioconductor workflow
            execution.
          </p>
        </div>

        <div className="mt-5 space-y-4">
          <div className="border-border-light bg-surface-secondary/60 text-text-secondary rounded-xl border p-3 text-xs">
            <div className="text-text-primary flex items-center gap-2 font-medium">
              <Layers className="text-primary h-3.5 w-3.5" />
              <span>Workspace Target: ./projects/{projectId}</span>
            </div>
            <p className="mt-1 leading-relaxed">
              The Workspace Agent directly inspects, edits, and compiles files in your report
              directory. You can steer the agent in a note, audit R code in Monaco, and review
              line-by-line Git diffs.
            </p>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-text-secondary text-xs font-semibold tracking-wider uppercase">
                Agent Execution Engine
              </span>
              <span className="text-text-tertiary text-[11px]">
                Choose agent runtime for this session
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {AGENT_ENGINES.map((engine) => {
                const Icon = engine.icon;
                const isSelected = selectedEngine === engine.key;
                return (
                  <button
                    key={engine.key}
                    type="button"
                    onClick={() => setSelectedEngine(engine.key)}
                    className={cn(
                      'group relative flex flex-col justify-between rounded-xl border p-3 text-left transition-all',
                      isSelected
                        ? 'border-primary bg-surface-secondary ring-primary/20 shadow-xs ring-2'
                        : 'border-border-light bg-surface-secondary/40 hover:border-border-medium hover:bg-surface-secondary/70',
                    )}
                  >
                    <div>
                      <div className="flex items-center gap-2.5">
                        <div
                          className={cn(
                            'flex h-7 w-7 items-center justify-center rounded-lg border transition-colors',
                            isSelected
                              ? 'border-primary/40 bg-primary/10 text-primary'
                              : 'border-border-light bg-surface-tertiary text-text-secondary group-hover:text-text-primary',
                          )}
                        >
                          <Icon size={16} className="text-text-primary" />
                        </div>
                        <div>
                          <h3 className="text-text-primary text-xs font-semibold">{engine.name}</h3>
                          <p className="text-text-tertiary text-[10px]">{engine.provider}</p>
                        </div>
                      </div>
                    </div>

                    <div className="text-text-tertiary mt-2.5 flex items-center gap-1.5 pt-1 text-[10px] font-medium">
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          isSelected ? 'bg-primary' : 'bg-border-medium',
                        )}
                      />
                      <span>{isSelected ? 'Selected' : 'Click to select'}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="border-border-light mt-5 flex items-center justify-between border-t pt-4">
          <div className="text-text-tertiary text-xs">
            Engine: <span className="text-text-primary font-semibold">{currentEngine.name}</span>
          </div>
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={onLaunchAgent}
            disabled={isLaunching || !workspaceAuthorized}
            className="gap-2 px-4 py-2 text-xs font-medium"
          >
            {isLaunching ? (
              <Spinner className="h-4 w-4 text-white" />
            ) : (
              <Play className="h-4 w-4 fill-white" />
            )}
            <span>{isLaunching ? 'Initializing Environment...' : 'Open Workspace'}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
