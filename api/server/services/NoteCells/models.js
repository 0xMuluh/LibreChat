const mongoose = require('mongoose');

const EXECUTION_STATUSES = ['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled'];

const noteCellSchema = new mongoose.Schema(
  {
    conversationId: { type: String, required: true, index: true },
    user: { type: String, required: true, index: true },
    messageId: { type: String, default: null, index: true },
    blockKey: { type: String, default: null },
    position: { type: Number, default: 0 },
    status: { type: String, default: 'active' },
    latestRevisionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    latestExecutionId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);

noteCellSchema.index({ conversationId: 1, user: 1, messageId: 1, blockKey: 1 });

const noteCellRevisionSchema = new mongoose.Schema(
  {
    cellId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    conversationId: { type: String, required: true, index: true },
    user: { type: String, required: true },
    revision: { type: Number, required: true },
    language: { type: String, default: 'r' },
    content: { type: String, default: '' },
    /** The agent's account of the analysis choices in this code, with links to the books. */
    choices: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

noteCellRevisionSchema.index({ cellId: 1, revision: 1 }, { unique: true });

const noteCellExecutionSchema = new mongoose.Schema(
  {
    cellId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    revisionId: { type: mongoose.Schema.Types.ObjectId, required: true },
    conversationId: { type: String, required: true, index: true },
    user: { type: String, required: true },
    attempt: { type: Number, default: 1 },
    status: { type: String, enum: EXECUTION_STATUSES, default: 'queued', index: true },
    timeoutSeconds: { type: Number, default: 600 },
    cancelRequested: { type: Boolean, default: false },
    error: { type: String, default: null },
    stdout: { type: String, default: null },
    markdown: { type: String, default: null },
    engineRunDir: { type: String, default: null },
    engineCellId: { type: String, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    phase: { type: String, default: null },
    phaseStartedAt: { type: Date, default: null },
    rStartedAt: { type: Date, default: null },
    bookRefs: { type: mongoose.Schema.Types.Mixed, default: null },
    /** Copied from the revision it ran. */
    choices: { type: String, default: null },
    filesTruncated: { type: Boolean, default: false },
  },
  { timestamps: true },
);

const noteExecutionArtifactSchema = new mongoose.Schema(
  {
    executionId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    conversationId: { type: String, required: true },
    user: { type: String, required: true },
    artifactType: {
      type: String,
      enum: ['plot', 'table', 'console', 'file', 'widget'],
      required: true,
    },
    relativePath: { type: String, required: true },
    mimeType: { type: String, default: 'application/octet-stream' },
    byteSize: { type: Number, default: 0 },
    modifiedAt: { type: Date, default: null },
    previewMarkdown: { type: String, default: null },
    rows: { type: Number, default: null },
    cols: { type: Number, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

const noteExecutionEventSchema = new mongoose.Schema(
  {
    executionId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    conversationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    eventType: { type: String, required: true },
    status: { type: String, default: null },
    payload: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

noteExecutionEventSchema.index({ executionId: 1, sequence: 1 }, { unique: true });

/** The scripts of a GitHub repository at one commit, which the agent and people comment on. */
const noteReviewSchema = new mongoose.Schema(
  {
    conversationId: { type: String, required: true, index: true },
    user: { type: String, required: true, index: true },
    repository: { type: String, required: true },
    url: { type: String, required: true },
    ref: { type: String, required: true },
    commit: { type: String, required: true },
    files: [
      {
        _id: false,
        path: { type: String, required: true },
        language: { type: String, required: true },
        content: { type: String, default: '' },
        lines: { type: Number, required: true },
      },
    ],
    skipped: [{ _id: false, path: { type: String }, reason: { type: String } }],
  },
  { timestamps: true },
);

const noteReviewCommentSchema = new mongoose.Schema(
  {
    reviewId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    conversationId: { type: String, required: true, index: true },
    user: { type: String, required: true, index: true },
    author: { type: String, enum: ['agent', 'person'], required: true },
    type: { type: String, enum: ['fix', 'mia', 'bioc', 'check', 'gap'], required: true },
    path: { type: String, default: null },
    fromLine: { type: Number, default: null },
    toLine: { type: Number, default: null },
    quote: { type: String, default: null },
    title: { type: String, required: true },
    why: { type: String, required: true },
    replacement: { type: String, default: null },
    link: { type: String, default: null },
    linkTitle: { type: String, default: null },
    mark: { type: String, enum: ['right', 'wrong', 'not_worth_saying', null], default: null },
    markedAt: { type: Date, default: null },
    /** A removed comment stays, so it can be put back. */
    removed: { type: Boolean, default: false },
    /** What the agent wrote, once a person changed it. */
    original: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);

function getModel(name, schema) {
  return mongoose.models[name] || mongoose.model(name, schema);
}

module.exports = {
  EXECUTION_STATUSES,
  NoteCell: getModel('NoteCell', noteCellSchema),
  NoteCellRevision: getModel('NoteCellRevision', noteCellRevisionSchema),
  NoteCellExecution: getModel('NoteCellExecution', noteCellExecutionSchema),
  NoteExecutionArtifact: getModel('NoteExecutionArtifact', noteExecutionArtifactSchema),
  NoteExecutionEvent: getModel('NoteExecutionEvent', noteExecutionEventSchema),
  NoteReview: getModel('NoteReview', noteReviewSchema),
  NoteReviewComment: getModel('NoteReviewComment', noteReviewCommentSchema),
};
