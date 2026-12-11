const mongoose = require('mongoose');

/**
 * A report's published site, served at /r/<name>/. One per report; the name stays the same when
 * the report is published again, unpublished, or published once more.
 */
const publishedReportSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    projectId: { type: String, required: true, unique: true },
    user: { type: String, required: true, index: true },
    title: { type: String, default: '' },
    /** 'public': anyone with the link. 'private': the owner, the emails below, and, with
     * `signedIn`, everyone signed in to OmicsBase. */
    visibility: { type: String, enum: ['public', 'private'], default: 'private' },
    emails: { type: [String], default: [] },
    signedIn: { type: Boolean, default: false },
    /** Public reports only: let search engines list it. */
    indexable: { type: Boolean, default: false },
    /** Raised whenever who may see the report changes, which ends the passes given before. */
    passVersion: { type: Number, default: 1 },
    bytes: { type: Number, default: 0 },
    files: { type: Number, default: 0 },
    excluded: { type: [String], default: [] },
    publishedAt: { type: Date, default: null },
    unpublishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

/**
 * The last rendered version of a report, copied from its Reports session so its author can read
 * it while no session runs. One per report, for its author only, served at /r/<name>/ like a
 * private publication.
 */
const reportSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    projectId: { type: String, required: true, unique: true },
    user: { type: String, required: true, index: true },
    /** When the session last rendered the site (its index.html), in milliseconds. */
    renderedAt: { type: Number, default: 0 },
    takenAt: { type: Date, default: null },
    bytes: { type: Number, default: 0 },
    files: { type: Number, default: 0 },
    passVersion: { type: Number, default: 1 },
  },
  { timestamps: true },
);

module.exports = {
  PublishedReport:
    mongoose.models.PublishedReport || mongoose.model('PublishedReport', publishedReportSchema),
  ReportSnapshot:
    mongoose.models.ReportSnapshot || mongoose.model('ReportSnapshot', reportSnapshotSchema),
};
