const mongoose = require('mongoose');
const { logger, sharedFileIds } = require('@librechat/data-schemas');
const {
  copyReviews,
  renameReviews,
  emitNoteEvent,
  cellRefsFilter,
  collectCellRefs,
} = require('@librechat/api');
const models = require('./models');
const { copyNoteFiles, noteDataFileOwner } = require('./engineClient');
const { getFiles } = require('~/models');

/** The note's searches of books and papers, which the citations in its replies are checked by. */
const SEARCH_LOGS = ['.omicsbase/knowledge-lookups.jsonl', '.omicsbase/literature-lookups.jsonl'];

/** Messages copied from a share name their uploads without the ids. */
const uploadsWithoutId = (messages) =>
  messages
    .flatMap(({ files }) => files ?? [])
    .filter(({ file_id, filename }) => !file_id && filename);

/** The uploads that messages name, each by its id or else by its name. */
const uploadRefs = (messages) => [
  ...sharedFileIds(messages),
  ...uploadsWithoutId(messages).map(({ filename }) => filename),
];

/** Every upload of the note, those in the trash too: the folder keeps its copy of them. */
function noteUploads(conversationId, userId, refs) {
  return getFiles(
    {
      user: userId,
      $or: [
        { conversationId },
        { 'metadata.conversationId': conversationId },
        { file_id: { $in: refs } },
      ],
    },
    null,
    'file_id filename',
    null,
    { includeTrashed: true },
  );
}

/**
 * What to copy of the folder with only these messages and cells of the note. Undefined, for the
 * whole folder with the R session, when the note has no other run or upload. Otherwise the folders
 * of the copied runs, the files those runs saved and the messages' uploads; without data, the run
 * folders alone.
 */
async function pathsToCopy({ conversationId, userId, isOwn, includeData, messages, cells, runs }) {
  const only = {
    runs: [...new Set(runs.map((run) => run.engineRunDir).filter(Boolean))],
    files: [],
    saved: [],
  };
  if (!includeData) {
    return only;
  }

  const noteMessages = await mongoose.models.Message.find({ conversationId, user: userId })
    .select('messageId content files attachments')
    .lean();
  const noteRefs = uploadRefs(noteMessages);
  const uploads = await noteUploads(conversationId, userId, noteRefs);
  const copiedIds = new Set(messages.map(({ messageId }) => messageId));
  const shown = new Set(
    uploadRefs([
      ...messages,
      // One's own messages arrive without their uploads in the trash.
      ...noteMessages.filter(({ messageId }) => copiedIds.has(messageId)),
    ]),
  );
  const holdsMore =
    [...noteRefs, ...uploads.map(({ file_id }) => file_id)].some((ref) => !shown.has(ref)) ||
    // A cell that never ran left nothing in the folder.
    (await models.NoteCell.exists({
      conversationId,
      _id: { $nin: cells.map((cell) => cell._id) },
      latestExecutionId: { $ne: null },
    }));
  if (!holdsMore) {
    return undefined;
  }

  const saved = await models.NoteExecutionArtifact.find({ conversationId, artifactType: 'file' })
    .select('executionId relativePath byteSize modifiedAt')
    .lean();
  const savedPaths = new Set(saved.map(({ relativePath }) => relativePath));
  const copiedRuns = new Set(runs.map((run) => String(run._id)));
  // With size and time, by which the engine leaves out a file that another run wrote over since.
  only.saved = saved
    .filter(({ executionId }) => copiedRuns.has(String(executionId)))
    .map(({ relativePath, byteSize, modifiedAt }) => ({
      path: relativePath,
      bytes: byteSize,
      modified: modifiedAt ? Math.floor(modifiedAt.getTime() / 1000) : null,
    }));

  const shownUploads = uploads.filter(({ file_id }) => shown.has(file_id));
  const hiddenNames = new Set(
    uploads.filter(({ file_id }) => !shown.has(file_id)).map(({ filename }) => filename),
  );
  const uploadsByName = uploadsWithoutId(messages).filter(
    ({ filename }) => !hiddenNames.has(filename),
  );
  for (const { file_id, filename } of [...shownUploads, ...uploadsByName]) {
    const path = `data/${filename}`;
    if (savedPaths.has(path)) {
      continue;
    }
    // The name can hold another upload's file when this one was renamed for another note.
    const holder = await noteDataFileOwner(conversationId, filename, file_id ?? '');
    if (holder === 'self' || holder === 'none') {
      only.files.push(path);
    }
  }
  if (isOwn) {
    only.files.push(...SEARCH_LOGS);
  }
  return only;
}

/**
 * Copies the note's folder, or with `part` only what `pathsToCopy` finds for it. A copy that is
 * `shared`, for another person, never has the note's searches.
 */
async function cloneProjectDirectory(
  sourceConversationId,
  targetConversationId,
  { includeData, shared, part },
) {
  try {
    const only = part && (await pathsToCopy({ ...part, includeData }));
    if (only && only.runs.length + only.files.length + only.saved.length === 0) {
      return;
    }
    const { copied } = await copyNoteFiles(
      String(sourceConversationId),
      String(targetConversationId),
      { includeData, only, shared },
    );
    if (copied) {
      logger.info(
        `[cloneNoteConversation] Copied workspace files from ${sourceConversationId} -> ${targetConversationId}`,
      );
    }
  } catch (err) {
    logger.warn('[cloneNoteConversation] Workspace directory copy skipped or failed:', err);
  }
}

async function updateClonedMessageNoteReferences({
  targetConversationId,
  cellIdMap = new Map(),
  execIdMap = new Map(),
  reviewIdMap,
}) {
  if (cellIdMap.size === 0 && execIdMap.size === 0 && reviewIdMap.size === 0) {
    return;
  }
  const Message = mongoose.models.Message;
  if (!Message) {
    return;
  }

  const messages = await Message.find({ conversationId: targetConversationId }).lean();
  for (const msg of messages) {
    let updated = false;
    let text = msg.text || '';

    text = text.replace(
      /<!--\s*noteCell\s+cellId=([^\s]+)\s+executionId=([^\s]+)(.*?-->)/g,
      (fullMatch, oldCellId, oldExecId, rest) => {
        const newCellId = cellIdMap.get(oldCellId) ? String(cellIdMap.get(oldCellId)) : oldCellId;
        const newExecId = execIdMap.get(oldExecId) ? String(execIdMap.get(oldExecId)) : oldExecId;
        if (newCellId !== oldCellId || newExecId !== oldExecId) {
          updated = true;
          return `<!-- noteCell cellId=${newCellId} executionId=${newExecId}${rest}`;
        }
        return fullMatch;
      },
    );

    let content = msg.content;
    if (Array.isArray(content)) {
      content = JSON.parse(JSON.stringify(content));
      for (const part of content) {
        if (part?.text?.value && typeof part.text.value === 'string') {
          part.text.value = part.text.value.replace(
            /<!--\s*noteCell\s+cellId=([^\s]+)\s+executionId=([^\s]+)(.*?-->)/g,
            (fullMatch, oldCellId, oldExecId, rest) => {
              const newCellId = cellIdMap.get(oldCellId)
                ? String(cellIdMap.get(oldCellId))
                : oldCellId;
              const newExecId = execIdMap.get(oldExecId)
                ? String(execIdMap.get(oldExecId))
                : oldExecId;
              if (newCellId !== oldCellId || newExecId !== oldExecId) {
                updated = true;
                return `<!-- noteCell cellId=${newCellId} executionId=${newExecId}${rest}`;
              }
              return fullMatch;
            },
          );
        }
        if (part?.tool_call?.output && typeof part.tool_call.output === 'string') {
          part.tool_call.output = part.tool_call.output.replace(
            /<!--\s*noteCell\s+cellId=([^\s]+)\s+executionId=([^\s]+)(.*?-->)/g,
            (fullMatch, oldCellId, oldExecId, rest) => {
              const newCellId = cellIdMap.get(oldCellId)
                ? String(cellIdMap.get(oldCellId))
                : oldCellId;
              const newExecId = execIdMap.get(oldExecId)
                ? String(execIdMap.get(oldExecId))
                : oldExecId;
              if (newCellId !== oldCellId || newExecId !== oldExecId) {
                updated = true;
                return `<!-- noteCell cellId=${newCellId} executionId=${newExecId}${rest}`;
              }
              return fullMatch;
            },
          );
        }
      }
    }

    if (reviewIdMap.size > 0) {
      const cloned = { text, content };
      const renamed = renameReviews(cloned, reviewIdMap);
      if (renamed !== cloned) {
        ({ text, content } = renamed);
        updated = true;
      }
    }

    if (updated) {
      await Message.updateOne(
        { _id: msg._id },
        { $set: { text, ...(content ? { content } : {}) } },
      );
    }
  }
}

/**
 * Clones NoteCells, revisions, executions, artifacts, events, code reviews, and project workspace
 * directory from a source conversation to a target conversation. With `includeData: false` the
 * workspace copy leaves out the uploaded files and the saved R session, and the runs keep no
 * figures or tables. With `messages`, the copied ones as read from the source, only the cells and
 * reviews they show are cloned, and a note that holds more than they show is copied without the
 * rest (`pathsToCopy`).
 */
async function cloneNoteConversation({
  sourceConversationId,
  targetConversationId,
  targetUserId,
  sourceUserId = targetUserId,
  messageIdMap = new Map(),
  includeData = true,
  messages,
}) {
  if (!sourceConversationId || !targetConversationId || !targetUserId) {
    return;
  }

  if (mongoose.connection.readyState !== 1) {
    return;
  }

  const forked = () =>
    emitNoteEvent('note.forked', {
      sourceConversationId,
      conversationId: targetConversationId,
      userId: targetUserId,
    });

  /** The figure addresses in a run's output name its note. */
  const renamed = (text) => text?.replaceAll(sourceConversationId, targetConversationId) || null;
  const runs = [];
  const shared = sourceUserId !== targetUserId;

  try {
    const refs = messages && collectCellRefs(messages);
    const scope = refs
      ? cellRefsFilter({
          ...refs,
          messageIds: messages.map((message) => message.messageId),
        })
      : {};
    const cells = scope
      ? await models.NoteCell.find({
          conversationId: sourceConversationId,
          user: sourceUserId,
          ...scope,
        }).lean()
      : [];
    const part = messages && {
      conversationId: sourceConversationId,
      userId: sourceUserId,
      isOwn: !shared,
      messages,
      cells,
      runs,
    };
    const reviewIdMap = await copyReviews(models, {
      sourceConversationId,
      sourceUserId,
      targetConversationId,
      targetUserId,
      reviewIds: refs?.reviewIds,
    }).catch((err) => {
      logger.error('[cloneNoteConversation] Error copying code reviews:', err);
      return new Map();
    });
    if (!cells || cells.length === 0) {
      await cloneProjectDirectory(sourceConversationId, targetConversationId, {
        includeData,
        shared,
        part,
      });
      await updateClonedMessageNoteReferences({ targetConversationId, reviewIdMap });
      forked();
      return;
    }

    const cellIdMap = new Map();
    const revIdMap = new Map();
    const execIdMap = new Map();

    for (const cell of cells) {
      const oldCellIdStr = String(cell._id);
      const newCellId = new mongoose.Types.ObjectId();
      cellIdMap.set(oldCellIdStr, newCellId);

      // 1. Clone revisions for this cell
      const revisions = await models.NoteCellRevision.find({ cellId: cell._id }).lean();
      for (const rev of revisions) {
        const oldRevIdStr = String(rev._id);
        const newRevId = new mongoose.Types.ObjectId();
        revIdMap.set(oldRevIdStr, newRevId);

        await models.NoteCellRevision.create({
          _id: newRevId,
          cellId: newCellId,
          conversationId: targetConversationId,
          user: targetUserId,
          revision: rev.revision,
          language: rev.language || 'r',
          content: rev.content ?? '',
        });
      }

      // 2. Clone executions for this cell
      const executions = await models.NoteCellExecution.find({ cellId: cell._id }).lean();
      runs.push(...executions.map(({ _id, engineRunDir }) => ({ _id, engineRunDir })));
      for (const exec of executions) {
        const oldExecIdStr = String(exec._id);
        const newExecId = new mongoose.Types.ObjectId();
        execIdMap.set(oldExecIdStr, newExecId);

        const newRevId = exec.revisionId ? revIdMap.get(String(exec.revisionId)) : null;

        await models.NoteCellExecution.create({
          _id: newExecId,
          cellId: newCellId,
          revisionId: newRevId || new mongoose.Types.ObjectId(),
          conversationId: targetConversationId,
          user: targetUserId,
          attempt: exec.attempt || 1,
          status: exec.status || 'completed',
          timeoutSeconds: exec.timeoutSeconds || 180,
          cancelRequested: false,
          error: renamed(exec.error),
          stdout: renamed(exec.stdout),
          markdown: renamed(exec.markdown),
          engineRunDir: exec.engineRunDir || null,
          engineCellId: exec.engineCellId || null,
          startedAt: exec.startedAt || null,
          finishedAt: exec.finishedAt || null,
          filesTruncated: includeData && exec.filesTruncated === true,
        });

        // 3. Clone artifacts for this execution, when the copy includes the note's files
        const artifacts = includeData
          ? await models.NoteExecutionArtifact.find({ executionId: exec._id }).lean()
          : [];
        for (const art of artifacts) {
          await models.NoteExecutionArtifact.create({
            _id: new mongoose.Types.ObjectId(),
            executionId: newExecId,
            conversationId: targetConversationId,
            user: targetUserId,
            artifactType: art.artifactType,
            relativePath: art.relativePath,
            mimeType: art.mimeType || 'application/octet-stream',
            byteSize: art.byteSize || 0,
            modifiedAt: art.modifiedAt || null,
            previewMarkdown: art.previewMarkdown || null,
            rows: art.rows ?? null,
            cols: art.cols ?? null,
          });
        }

        // 4. Clone events for this execution
        const events = await models.NoteExecutionEvent.find({ executionId: exec._id }).lean();
        for (const ev of events) {
          await models.NoteExecutionEvent.create({
            _id: new mongoose.Types.ObjectId(),
            executionId: newExecId,
            conversationId: targetConversationId,
            sequence: ev.sequence,
            eventType: ev.eventType,
            status: ev.status || null,
            payload: ev.payload ? { ...ev.payload, error: renamed(ev.payload.error) } : null,
          });
        }
      }

      // 5. Clone NoteCell document
      const mappedMessageId =
        (cell.messageId && messageIdMap.get(cell.messageId)) || cell.messageId;
      const latestRevId = cell.latestRevisionId
        ? revIdMap.get(String(cell.latestRevisionId))
        : null;
      const latestExecId = cell.latestExecutionId
        ? execIdMap.get(String(cell.latestExecutionId))
        : null;

      await models.NoteCell.create({
        _id: newCellId,
        conversationId: targetConversationId,
        user: targetUserId,
        messageId: mappedMessageId || null,
        blockKey: cell.blockKey || null,
        position: cell.position || 0,
        status: cell.status || 'active',
        latestRevisionId: latestRevId,
        latestExecutionId: latestExecId,
      });
    }

    // 6. Clone project directory on disk
    await cloneProjectDirectory(sourceConversationId, targetConversationId, {
      includeData,
      shared,
      part,
    });

    // 7. Update cellId / executionId / reviewId metadata in cloned messages
    await updateClonedMessageNoteReferences({
      targetConversationId,
      cellIdMap,
      execIdMap,
      reviewIdMap,
    });

    logger.info(
      `[cloneNoteConversation] Cloned ${cells.length} NoteCells from ${sourceConversationId} to ${targetConversationId} for user ${targetUserId}`,
    );
    forked();
  } catch (err) {
    logger.error('[cloneNoteConversation] Error cloning note conversation:', err);
  }
}

module.exports = {
  cloneNoteConversation,
};
