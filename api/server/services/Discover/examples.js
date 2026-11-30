/**
 * OmicsBase: Examples are the publicly shared notes. A share becomes an example
 * as soon as it is public; the optional `discover_examples` collection adds the
 * card details a share does not carry (field, dataset, summary, cover plot) and
 * lets an example be hidden or pinned. A row with `report: <name>` instead of a share
 * adds a published report, for as long as it is published for anyone with the link.
 */
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { ResourceType, PermissionBits } = require('librechat-data-provider');
const { findPubliclyAccessibleResources } = require('~/server/services/PermissionService');
const { fetchArtifactFromEngine } = require('~/server/services/NoteCells/engineClient');
const { PublishedReport } = require('~/server/services/ReportPublishing/models');
const { shuffle } = require('./shuffle');

const METADATA_COLLECTION = 'discover_examples';
const MAX_PAGE_SIZE = 48;
const COVER_PATH = /^runs\/[\w-]+\/plots\/[\w.-]+\.(png|jpe?g|svg)$/;
/** A figure inside a published report's site, such as `beta-diversity_files/figure-html/fig-pcoa-1.png`. */
const REPORT_COVER_PATH = /^(?!.*\.\.)[\w-][\w./-]*\.(png|jpe?g|svg|webp)$/;

const notExpired = () => ({ $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }] });

async function loadMetadata(shareIds) {
  const db = mongoose.connection.db;
  if (!db || shareIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .collection(METADATA_COLLECTION)
    .find({ shareId: { $in: shareIds } })
    .toArray();
  return new Map(rows.map((row) => [row.shareId, row]));
}

/** The card fields shared by notes and reports, from a `discover_examples` row. */
function card(meta) {
  return {
    summary: meta.summary ?? '',
    field: meta.field ?? '',
    dataset: meta.dataset ?? '',
    source: meta.source ?? '',
    prompt: meta.prompt ?? '',
    pinned: meta.pinned === true,
    order: typeof meta.order === 'number' ? meta.order : Number.MAX_SAFE_INTEGER,
    hidden: meta.hidden === true,
  };
}

async function listNoteExamples() {
  const ids = await findPubliclyAccessibleResources({
    resourceType: ResourceType.SHARED_LINK,
    requiredPermissions: PermissionBits.VIEW,
  });
  if (!ids.length) {
    return [];
  }

  const SharedLink = mongoose.models.SharedLink;
  const shares = await SharedLink.find({ _id: { $in: ids }, ...notExpired() })
    .select('shareId title createdAt')
    .sort({ createdAt: -1 })
    .lean();

  const metadata = await loadMetadata(shares.map((share) => share.shareId));
  return shares.map((share) => {
    const meta = metadata.get(share.shareId) ?? {};
    return {
      ...card(meta),
      shareId: share.shareId,
      title: share.title || 'Untitled',
      mode: meta.mode ?? 'notes',
      hasCover: typeof meta.cover === 'string' && COVER_PATH.test(meta.cover),
      createdAt: share.createdAt,
    };
  });
}

/** Published reports named in `discover_examples` that anyone with the link may open. */
async function listReportExamples() {
  const db = mongoose.connection.db;
  if (!db) {
    return [];
  }
  const rows = await db
    .collection(METADATA_COLLECTION)
    .find({ report: { $type: 'string' } })
    .toArray();
  if (rows.length === 0) {
    return [];
  }
  const reports = await PublishedReport.find({
    name: { $in: rows.map((row) => row.report) },
    visibility: 'public',
    publishedAt: { $ne: null },
    unpublishedAt: null,
  })
    .select('name title publishedAt')
    .lean();
  const byName = new Map(reports.map((report) => [report.name, report]));

  return rows
    .filter((row) => byName.has(row.report))
    .map((row) => {
      const report = byName.get(row.report);
      const url = `/r/${encodeURIComponent(report.name)}/`;
      const cover =
        typeof row.cover === 'string' && REPORT_COVER_PATH.test(row.cover) ? row.cover : '';
      return {
        ...card(row),
        shareId: `report-${report.name}`,
        title: row.title || report.title || 'Untitled',
        mode: 'reports',
        url,
        coverUrl: cover ? url + cover : '',
        hasCover: cover !== '',
        createdAt: report.publishedAt,
      };
    });
}

/**
 * All examples that are not hidden: pinned ones first in their `order`, then the rest in a
 * shuffled order for this seed.
 */
async function listAllExamples(seed) {
  const [notes, reports] = await Promise.all([listNoteExamples(), listReportExamples()]);
  const examples = [...notes, ...reports].filter((example) => !example.hidden);
  const pinned = examples.filter((example) => example.pinned).sort((a, b) => a.order - b.order);
  return [
    ...pinned,
    ...shuffle(
      examples.filter((example) => !example.pinned),
      seed,
    ),
  ];
}

/**
 * One page of examples, filtered by field, mode and a free-text query.
 * Filtering happens in memory: public examples are counted in hundreds.
 */
async function listExamples({
  page = 1,
  pageSize = 12,
  field = '',
  mode = '',
  q = '',
  perField = 0,
  seed,
} = {}) {
  const size = Math.min(Math.max(Number(pageSize) || 12, 1), MAX_PAGE_SIZE);
  const query = String(q).trim().toLowerCase();

  const all = await listAllExamples(seed);
  /* A comma-separated list matches any of its fields, e.g. "Proteomics,Metabolomics". */
  const wanted = String(field).split(',').filter(Boolean);
  const filtered = all.filter(
    (example) =>
      (wanted.length === 0 || wanted.includes(example.field)) &&
      (!mode || example.mode === mode) &&
      (!query ||
        [
          example.title,
          example.summary,
          example.field,
          example.dataset,
          example.source,
          example.prompt,
        ]
          .join(' ')
          .toLowerCase()
          .includes(query)),
  );

  const fields = [...new Set(all.map((example) => example.field).filter(Boolean))];

  /* A spread across fields, e.g. for suggestions: up to `perField` examples
     with a cover from each field, rotating daily. */
  const spread = Math.min(Math.max(Number(perField) || 0, 0), 4);
  if (spread > 0) {
    const day = Math.floor(Date.now() / 86_400_000);
    const items = fields.flatMap((name) => {
      const pool = filtered.filter((example) => example.field === name && example.hasCover);
      return pool
        .slice(0, spread)
        .map((_, i) => pool[(day + i) % pool.length])
        .map(({ order: _order, hidden: _hidden, pinned: _pinned, ...example }) => example);
    });
    return { items, total: items.length, page: 1, pages: 1, pageSize: items.length, fields };
  }

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(Math.max(Number(page) || 1, 1), pages);
  const start = (current - 1) * size;
  const items = filtered
    .slice(start, start + size)
    .map(({ order: _order, hidden: _hidden, pinned: _pinned, ...example }) => example);

  return { items, total: filtered.length, page: current, pages, pageSize: size, fields };
}

/** The cover plot of a public example, read from the engine. Null if there is none. */
async function getExampleCover(shareId) {
  const ids = await findPubliclyAccessibleResources({
    resourceType: ResourceType.SHARED_LINK,
    requiredPermissions: PermissionBits.VIEW,
  });
  const SharedLink = mongoose.models.SharedLink;
  const share = await SharedLink.findOne({ shareId, _id: { $in: ids }, ...notExpired() })
    .select('conversationId')
    .lean();
  if (!share) {
    return null;
  }

  const meta = (await loadMetadata([shareId])).get(shareId);
  if (!meta || typeof meta.cover !== 'string' || !COVER_PATH.test(meta.cover)) {
    return null;
  }

  try {
    return await fetchArtifactFromEngine(share.conversationId, meta.cover);
  } catch (error) {
    logger.warn(`[discover] Cover not available for ${shareId}: ${error.message}`);
    return null;
  }
}

module.exports = { listExamples, getExampleCover, METADATA_COLLECTION };
