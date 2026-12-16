import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import axios from 'axios';
import { useToastContext } from '@librechat/client';
import type { Shown, TablePreview, NoteStructure, RCellBlockProps, InteractivePage } from './types';
import {
  noteCellsApi,
  TERMINAL_STATUSES,
  type NoteCell,
  type NoteCellExecution,
  type NoteArtifact,
} from '~/data-provider/Notes/notesCellsApi';
import { loadPages, loadStructures, isPageArtifact } from './artifacts';
import { parseCellMeta, parseMarkdownOutput } from './parsing';
import { addonRefusalOf } from '~/addons/refusal';
import { useShareContext } from '~/Providers';

/** The server refused the card's cell because its message is saved in another note. */
/** A run that saved no figures or structures. */
const NONE = { items: [], skipped: 0 };

function inOtherNote(err: unknown): boolean {
  return (
    axios.isAxiosError(err) &&
    err.response?.status === 409 &&
    err.response.data?.code === 'message_in_other_note'
  );
}

/** True once the cell holds a revision saved after the tool call created it. */
function holdsSavedRevision(cell: NoteCell): boolean {
  return (cell.revision?.revision ?? 1) > 1;
}

export function useRCell(
  {
    initialCode,
    initialOutput,
    initialPlots = [],
    initialTables = [],
    isAgentGenerated = false,
    isParentRunning = false,
    cellId: cellIdProp,
    executionId: executionIdProp,
    blockKey: blockKeyProp,
  }: RCellBlockProps,
  conversationId: string | null | undefined,
  messageId: string | undefined,
) {
  const { showToast } = useToastContext();
  const { isSharedConvo } = useShareContext();

  const metaFromOutput = useMemo(() => parseCellMeta(initialOutput), [initialOutput]);
  // Never derive blockKey from code content — streaming code would create new cells every chunk.
  const blockKey =
    blockKeyProp ||
    (messageId ? `msg-${messageId}-${cellIdProp || metaFromOutput.cellId || 'r'}` : null) ||
    (cellIdProp || metaFromOutput.cellId
      ? `cell-${cellIdProp || metaFromOutput.cellId}`
      : 'r-pending');

  const [code, setCode] = useState(initialCode ? initialCode.trim() : '');
  const [savedCode, setSavedCode] = useState(initialCode ? initialCode.trim() : '');
  const [isEditing, setIsEditing] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [cellId, setCellId] = useState<string | null>(cellIdProp || metaFromOutput.cellId || null);
  const [execution, setExecution] = useState<NoteCellExecution | null>(null);
  const [history, setHistory] = useState<NoteCellExecution[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [authPlotUrls, setAuthPlotUrls] = useState<string[]>([]);
  const [pages, setPages] = useState<Shown<InteractivePage>>(NONE);
  const [structures, setStructures] = useState<Shown<NoteStructure>>(NONE);
  const [tables, setTables] = useState<TablePreview[]>(initialTables);
  const [legacyStdout, setLegacyStdout] = useState<string | null>(null);

  const wasLive = useRef(isParentRunning);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const blobUrlsRef = useRef<string[]>([]);
  // Which load the figures and structures arriving now belong to; an older run's are dropped.
  const loadRef = useRef(0);
  // Set once the cell record holds a revision saved after its creation: from then on that
  // revision, not the tool call's code, is what the cell shows and runs.
  const hasSavedRevision = useRef(false);
  const [userEdited, setUserEdited] = useState(false);
  // The agent reran this cell from a later tool call, whose card shows it; this card draws nothing.
  const [superseded, setSuperseded] = useState(false);
  // The code of an earlier run picked from the history, shown with its output in place of
  // the cell's newer code until the cell is edited or run.
  const [runCode, setRunCode] = useState<string | null>(null);
  const rerunLater = (cell: NoteCell) =>
    isAgentGenerated && !!blockKeyProp && !!cell.blockKey && cell.blockKey !== blockKeyProp;
  // The note this card's message belongs to: the first saved note id it is drawn under. While the
  // page switches notes, the old note's cards are drawn under the new note's id; they stay put.
  const ownNote = useRef<{ messageId: string; conversationId: string } | null>(null);

  const isDirty = userEdited && code !== savedCode;
  const execStatus = execution?.status ?? null;
  const isActive = !!execStatus && !TERMINAL_STATUSES.has(execStatus);

  const clearPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const revokeBlobs = useCallback(() => {
    for (const url of blobUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    blobUrlsRef.current = [];
  }, []);

  const loadArtifacts = useCallback(
    async (exec: NoteCellExecution) => {
      revokeBlobs();
      const arts = exec.artifacts || [];
      const plotArts = arts.filter((a) => a.artifactType === 'plot' && a.contentUrl);
      const tableArts = arts.filter((a) => a.artifactType === 'table');
      // Figures and structures arrive on their own, so a large page never holds back the plots.
      const load = ++loadRef.current;
      const shown = Promise.all([loadPages(arts), loadStructures(arts)]).then(
        ([nextPages, nextStructures]) => {
          if (load === loadRef.current) {
            setPages(nextPages);
            setStructures(nextStructures);
          }
        },
      );

      const plotUrls: string[] = [];
      for (const art of plotArts) {
        try {
          const res = await axios.get(art.contentUrl!, { responseType: 'blob' });
          const url = URL.createObjectURL(res.data);
          blobUrlsRef.current.push(url);
          plotUrls.push(url);
        } catch {
          /* skip */
        }
      }
      setAuthPlotUrls(plotUrls);

      setTables(
        tableArts.map((a: NoteArtifact, i) => ({
          file: a.relativePath.split('/').pop() || `table_${i}.csv`,
          rows: a.rows ?? 0,
          cols: a.cols ?? 0,
          markdown: a.previewMarkdown || '',
          url: a.contentUrl || undefined,
        })),
      );

      if (!plotUrls.length && !tableArts.length && !arts.some(isPageArtifact) && exec.markdown) {
        const { plots, cleanedText } = parseMarkdownOutput(exec.markdown);
        setLegacyStdout(cleanedText);
        if (plots.length) {
          setAuthPlotUrls(plots);
        }
      } else {
        setLegacyStdout(null);
      }
      await shown;
    },
    [revokeBlobs],
  );

  const startPolling = useCallback(
    (cId: string, eId: string) => {
      if (!conversationId) {
        return;
      }
      clearPoll();
      pollRef.current = setInterval(async () => {
        try {
          const next = await noteCellsApi.getExecution(conversationId, cId, eId);
          setExecution(next);
          if (TERMINAL_STATUSES.has(next.status)) {
            clearPoll();
            await loadArtifacts(next);
            const hist = await noteCellsApi.listExecutions(conversationId, cId);
            setHistory(hist.executions || []);
          }
        } catch {
          /* keep polling briefly */
        }
      }, 1500);
    },
    [conversationId, clearPoll, loadArtifacts],
  );

  // A live agent cell: the tool output that names the cell arrives only when the
  // run ends, so find the cell by the tool call's blockKey and follow its run.
  const attachByBlockKey = useCallback(
    (convoId: string, key: string) => {
      clearPoll();
      const lookup = setInterval(async () => {
        try {
          const cell = await noteCellsApi.findCellByBlockKey(convoId, key);
          const executionId = cell.latestExecution?.id || cell.latestExecutionId;
          if (pollRef.current !== lookup || !executionId) {
            return;
          }
          setCellId(cell.id);
          if (cell.latestExecution) {
            setExecution(cell.latestExecution);
          }
          setIsBootstrapping(false);
          startPolling(cell.id, executionId);
        } catch {
          /* 404 until the agent's run has created the cell */
        }
      }, 1500);
      pollRef.current = lookup;
    },
    [clearPoll, startPolling],
  );

  // Bootstrap: bind durable cell
  useEffect(() => {
    if (!isSharedConvo && messageId && conversationId && conversationId !== 'new') {
      const own = ownNote.current;
      if (own?.messageId === messageId && own.conversationId !== conversationId) {
        return;
      }
      ownNote.current = { messageId, conversationId };
    }
    let cancelled = false;
    async function boot() {
      if (isSharedConvo) {
        setIsBootstrapping(false);
        const resolvedCellId = cellIdProp || metaFromOutput.cellId || cellId;
        if (resolvedCellId) {
          setCellId(resolvedCellId);
        }
        // In a shared view `conversationId` is the shareId (RCell passes it), which the note routes accept
        // for reading. The cell record, not the tool call, holds the code the owner sees.
        if (resolvedCellId && conversationId) {
          try {
            const shared = await noteCellsApi.getCell(conversationId, resolvedCellId);
            if (cancelled) {
              return;
            }
            if (rerunLater(shared)) {
              setSuperseded(true);
              return;
            }
            hasSavedRevision.current = holdsSavedRevision(shared);
            if (hasSavedRevision.current) {
              const saved = (shared.revision?.content ?? '').trim();
              setCode(saved);
              setSavedCode(saved);
            }
            const latest = shared.latestExecution;
            if (latest) {
              setExecution(latest);
              setHistory([latest]);
              if (TERMINAL_STATUSES.has(latest.status)) {
                await loadArtifacts(latest);
              } else {
                startPolling(shared.id, latest.id);
              }
              return;
            }
          } catch {
            /* show the tool output below */
          }
        }
        if (!cancelled && initialOutput) {
          const fallback: NoteCellExecution = {
            id: executionIdProp || metaFromOutput.executionId || 'shared',
            cellId: resolvedCellId || 'shared',
            revisionId: '',
            attempt: 1,
            timeoutSeconds: 180,
            status: metaFromOutput.status || 'completed',
            markdown: initialOutput.replace(/<!--.*?-->/g, '').trim(),
          };
          setExecution(fallback);
          await loadArtifacts(fallback);
        }
        return;
      }

      wasLive.current ||= isParentRunning;
      if (
        isAgentGenerated &&
        wasLive.current &&
        metaFromOutput.cellId &&
        metaFromOutput.executionId &&
        metaFromOutput.status
      ) {
        const result: NoteCellExecution = {
          id: metaFromOutput.executionId,
          cellId: metaFromOutput.cellId,
          revisionId: '',
          attempt: 1,
          timeoutSeconds: 180,
          status: metaFromOutput.status,
          markdown: initialOutput?.replace(/<!--.*?-->/g, '').trim() || '',
        };
        setCellId(result.cellId);
        setExecution(result);
        setHistory([result]);
        if (!hasSavedRevision.current) {
          setSavedCode(initialCode.trim());
        }
        setIsBootstrapping(false);
        await loadArtifacts(result);
        if (conversationId && conversationId !== 'new') {
          Promise.all([
            noteCellsApi.getExecution(
              conversationId,
              metaFromOutput.cellId,
              metaFromOutput.executionId,
            ),
            noteCellsApi.listExecutions(conversationId, metaFromOutput.cellId),
          ])
            .then(async ([full, h]) => {
              if (cancelled) {
                return;
              }
              setExecution(full);
              setHistory(h?.executions || []);
              await loadArtifacts(full);
            })
            .catch(() => {});
        }
        return;
      }
      if (isAgentGenerated && isParentRunning) {
        if (
          blockKeyProp &&
          !cellIdProp &&
          !metaFromOutput.cellId &&
          conversationId &&
          conversationId !== 'new'
        ) {
          attachByBlockKey(conversationId, blockKeyProp);
        }
        return;
      }
      if (!conversationId || conversationId === 'new') {
        setIsBootstrapping(false);
        return;
      }
      try {
        const cell = await noteCellsApi.createOrFindCell(conversationId, {
          content: code,
          messageId: messageId || null,
          blockKey,
          cellId: cellIdProp || metaFromOutput.cellId || cellId || undefined,
        });
        if (cancelled) {
          return;
        }
        if (rerunLater(cell)) {
          setSuperseded(true);
          return;
        }
        setCellId(cell.id);
        const revContent = cell.revision?.content ?? code;
        // Agent cells already have a saved revision from execute_r_cell — don't look "Unsaved".
        const display = (initialCode || revContent || '').trim();
        const canonical = (revContent || display).trim();
        hasSavedRevision.current = holdsSavedRevision(cell);
        setCode(isAgentGenerated && !hasSavedRevision.current ? display || canonical : canonical);
        setSavedCode(canonical || display);
        setUserEdited(false);

        let exec = cell.latestExecution || null;
        // The cell's latest run belongs to the code it shows; the tool call's run is the fallback.
        const preferredExecId =
          cell.latestExecutionId || executionIdProp || metaFromOutput.executionId;
        if (preferredExecId && cell.id) {
          try {
            exec = await noteCellsApi.getExecution(conversationId, cell.id, preferredExecId);
          } catch {
            /* use latest */
          }
        }
        if (exec) {
          setExecution(exec);
          if (!TERMINAL_STATUSES.has(exec.status)) {
            startPolling(cell.id, exec.id);
          } else {
            await loadArtifacts(exec);
          }
        } else if (initialOutput) {
          const { plots, cleanedText } = parseMarkdownOutput(initialOutput);
          setLegacyStdout(cleanedText);
          setAuthPlotUrls(Array.from(new Set([...initialPlots, ...plots])));
        }

        const hist = await noteCellsApi.listExecutions(conversationId, cell.id);
        if (!cancelled) {
          setHistory(hist.executions || []);
        }
      } catch (err) {
        if (!cancelled && !inOtherNote(err)) {
          showToast({
            message: err instanceof Error ? err.message : 'Failed to bind note cell',
            status: 'warning',
          });
        }
      } finally {
        if (!cancelled) {
          setIsBootstrapping(false);
        }
      }
    }
    boot();
    return () => {
      cancelled = true;
      clearPoll();
      revokeBlobs();
    };
    // intentionally once per conversation/message/block
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, messageId, blockKey, isParentRunning, metaFromOutput.executionId]);

  useEffect(() => {
    if (!initialCode || !initialCode.trim() || isEditing || userEdited) {
      return;
    }
    if (hasSavedRevision.current) {
      return;
    }
    const next = initialCode.trim();
    setCode(next);
    // Keep draft and saved in sync for streamed/agent updates unless the user edited.
    setSavedCode(next);
  }, [initialCode, isEditing, userEdited]);

  const handleCodeChange = useCallback((value: string) => {
    setUserEdited(true);
    setCode(value);
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2000);
    } catch {
      showToast({ message: 'Failed to copy code', status: 'error' });
    }
  }, [code, showToast]);

  const handleSave = useCallback(async () => {
    if (!conversationId || !cellId || isSaving) {
      return;
    }
    setIsSaving(true);
    try {
      await noteCellsApi.appendRevision(conversationId, cellId, code);
      hasSavedRevision.current = true;
      setSavedCode(code);
      setUserEdited(false);
      showToast({ message: 'Cell saved', status: 'success' });
    } catch (err) {
      showToast({
        message: addonRefusalOf(err) ?? (err instanceof Error ? err.message : 'Save failed'),
        status: 'error',
      });
    } finally {
      setIsSaving(false);
    }
  }, [conversationId, cellId, code, isSaving, showToast]);

  const handleRun = useCallback(async () => {
    if (!conversationId || !cellId || isDirty || isActive) {
      return;
    }
    try {
      const exec = await noteCellsApi.execute(conversationId, cellId);
      setRunCode(null);
      setExecution(exec);
      setAuthPlotUrls([]);
      loadRef.current++;
      setPages(NONE);
      setStructures(NONE);
      setTables([]);
      setLegacyStdout(null);
      startPolling(cellId, exec.id);
    } catch (err) {
      showToast({
        message: addonRefusalOf(err) ?? (err instanceof Error ? err.message : 'Execute failed'),
        status: 'error',
      });
    }
  }, [conversationId, cellId, isDirty, isActive, startPolling, showToast]);

  const handleCancel = useCallback(async () => {
    if (!conversationId || !cellId || !execution?.id) {
      return;
    }
    try {
      const next = await noteCellsApi.cancel(conversationId, cellId, execution.id);
      setExecution(next);
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : 'Cancel failed', status: 'error' });
    }
  }, [conversationId, cellId, execution?.id, showToast]);

  const executionError =
    execution?.error ||
    (execStatus === 'failed' && !execution?.stdout && !legacyStdout
      ? 'Execution failed without error details'
      : null);

  const stdout = execution?.stdout || legacyStdout;

  useEffect(() => {
    if (isEditing) {
      setRunCode(null);
    }
  }, [isEditing]);

  const handleSelectHistory = useCallback(
    async (executionId: string) => {
      if (!conversationId || !cellId) return;
      const full = await noteCellsApi.getExecution(conversationId, cellId, executionId);
      setRunCode(full.code != null && full.code.trim() !== code.trim() ? full.code : null);
      setExecution(full);
      await loadArtifacts(full);
      setShowHistory(false);
    },
    [conversationId, cellId, code, loadArtifacts],
  );

  return {
    superseded,
    runCode,
    handleSelectHistory,
    code,
    isEditing,
    setIsEditing,
    isCopied,
    isSaving,
    isBootstrapping,
    execution,
    history,
    showHistory,
    setShowHistory,
    authPlotUrls,
    pages,
    structures,
    tables,
    isDirty,
    execStatus,
    isActive,
    cellId,
    handleCodeChange,
    handleCopy,
    handleSave,
    handleRun,
    handleCancel,
    executionError,
    stdout,
  };
}
