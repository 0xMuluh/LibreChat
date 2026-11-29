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

module.exports = {
  PublishedReport:
    mongoose.models.PublishedReport || mongoose.model('PublishedReport', publishedReportSchema),
};
