// Phase F2 — the vocabulary and validation for collections and categories. This module decides what a group row is
// allowed to say and what a membership list is allowed to contain; worker/src/group-store.js persists it and
// worker/migrations/store/0022_work_groups.sql refuses the parts of it the database must not be talked into.
//
// One table serves both words the Owner uses. A «مجموعه» is a curated show and a «دسته» is a facet, but both are a named
// set of works, so they share columns and differ in the two rules that are stated on the kind in the migration: a
// collection is ordered by the Owner and a work may sit in many of them, a category is unordered and a work carries at
// most one. Splitting them into two tables would have meant two of every query, panel surface and invariant for a
// distinction the Owner makes in words.
//
// Membership is stored by product **id**, not by slug. That is the difference from the studio, where a document names a
// work by the slug written inside its text and therefore needs the Phase F1 rename guard: a foreign key cannot go stale
// in the same way a string can, so renaming a work costs nothing here and deleting one leaves the group intact with one
// fewer work — which the panel states before the Owner acts rather than after.
import { HttpError, stripInvisibleFormatting } from './validation.js';
import { STUDIO_SLUG_PATTERN } from './studio-schema.js';

export const GROUP_KINDS = Object.freeze(['collection', 'category']);
export const GROUP_STATUSES = Object.freeze(['draft', 'published']);
// Mirrored by CHECK constraints in 0022, and test/work-groups.test.js asserts these numbers are the numbers in that
// file: a layer that validates a longer title than the row can hold reports a store error as if it were the Owner's.
export const GROUP_TITLE_FA_MAX = 120;
export const GROUP_TITLE_EN_MAX = 160;
export const GROUP_SUMMARY_MAX = 500;
export const GROUP_POSITION_MAX = 999;
// Works per group, and groups per read. A collection is a curated show, not an export: past this size the Owner is
// describing the whole catalogue, which the catalogue page already does.
export const GROUP_WORKS_MAX = 100;
export const GROUP_LIST_MAX = 200;

const GROUP_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function validateGroupId(value) {
  const id = typeof value === 'string' ? value : '';
  if (!GROUP_ID.test(id)) throw new HttpError(404, 'Work group not found');
  return id;
}

// Every group field is a single line the panel renders and a public page may print: titles are one line by nature and a
// summary is a sentence, not an article. Whitespace is collapsed and markup is refused, which is how the shipped
// editable copy in worker/src/content-schema.js is treated, so stored text cannot arrive holding a tag that a future
// renderer interprets.
function cleanGroupText(value, label, max, { required = true } = {}) {
  if (value == null || value === '') {
    if (required) throw new HttpError(400, label + ' is required');
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, label + ' must be text');
  const clean = stripInvisibleFormatting(value).replace(/\s+/gu, ' ').trim();
  if (clean === '') {
    if (required) throw new HttpError(400, label + ' is required');
    return '';
  }
  if (/[<>]/.test(clean)) throw new HttpError(400, label + ' must not contain markup');
  if (Array.from(clean).length > max) throw new HttpError(400, label + ' is too long');
  return clean;
}

export function validateGroupSlug(value) {
  const slug = typeof value === 'string' ? value.trim() : '';
  // The studio's pattern, reused rather than restated: one rule for what a public name looks like, so a work, a page
  // and a collection cannot each grow a slightly forgiving version of the same check.
  if (!STUDIO_SLUG_PATTERN.test(slug)) {
    throw new HttpError(400, 'Group slug must be lowercase latin letters, digits and dashes');
  }
  return slug;
}

export function validateGroupKind(value) {
  const kind = typeof value === 'string' ? value : '';
  if (!GROUP_KINDS.includes(kind)) throw new HttpError(400, 'Group kind must be collection or category');
  return kind;
}

/** The create shape. A group starts as a draft with no works; both are the migration's rules, restated for the message. */
export function validateGroupCreate(input) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const unknown = Object.keys(body).filter((key) => !['kind', 'slug', 'titleFa', 'titleEn', 'summaryFa', 'summaryEn', 'position', 'works'].includes(key));
  if (unknown.length) throw new HttpError(400, 'Unknown group field: ' + unknown[0]);
  const out = {
    kind: validateGroupKind(body.kind),
    slug: validateGroupSlug(body.slug),
    titleFa: cleanGroupText(body.titleFa, 'Persian title', GROUP_TITLE_FA_MAX),
    titleEn: cleanGroupText(body.titleEn, 'English title', GROUP_TITLE_EN_MAX),
    summaryFa: cleanGroupText(body.summaryFa, 'Persian summary', GROUP_SUMMARY_MAX, { required: false }),
    summaryEn: cleanGroupText(body.summaryEn, 'English summary', GROUP_SUMMARY_MAX, { required: false }),
    position: validateGroupPosition(body.position),
    works: validateGroupWorks(body.works)
  };
  return out;
}

/** The edit shape. Everything except `rev` is optional, and an empty summary means the same thing as no summary. */
export function validateGroupUpdate(input) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const unknown = Object.keys(body).filter((key) => !['slug', 'titleFa', 'titleEn', 'summaryFa', 'summaryEn', 'position', 'rev'].includes(key));
  if (unknown.length) throw new HttpError(400, 'Unknown group field: ' + unknown[0]);
  if (!Number.isSafeInteger(body.rev) || body.rev < 1) throw new HttpError(400, 'A current group revision is required');
  const out = { rev: body.rev };
  if (body.slug !== undefined && body.slug !== null) out.slug = validateGroupSlug(body.slug);
  if (body.titleFa !== undefined) out.titleFa = cleanGroupText(body.titleFa, 'Persian title', GROUP_TITLE_FA_MAX);
  if (body.titleEn !== undefined) out.titleEn = cleanGroupText(body.titleEn, 'English title', GROUP_TITLE_EN_MAX);
  if (body.summaryFa !== undefined) out.summaryFa = cleanGroupText(body.summaryFa, 'Persian summary', GROUP_SUMMARY_MAX, { required: false });
  if (body.summaryEn !== undefined) out.summaryEn = cleanGroupText(body.summaryEn, 'English summary', GROUP_SUMMARY_MAX, { required: false });
  if (body.position !== undefined) out.position = validateGroupPosition(body.position);
  return out;
}

export function validateGroupPosition(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > GROUP_POSITION_MAX) {
    throw new HttpError(400, 'Group position must be between 0 and ' + GROUP_POSITION_MAX);
  }
  return value;
}

export function validateGroupStatus(value) {
  const status = typeof value === 'string' ? value : '';
  if (!GROUP_STATUSES.includes(status)) throw new HttpError(400, 'Group status must be draft or published');
  return status;
}

export function validateGroupRev(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new HttpError(400, 'A current group revision is required');
  return value;
}

/**
 * The membership list, in the Owner's order. Product ids are the join key, duplicates are the Owner's mistake rather
 * than a second row, and an id that is not in the catalogue is refused here rather than silently dropped at read time
 * — a collection that quietly lost a work is the failure this whole phase exists to prevent.
 */
export function validateGroupWorks(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'Group works must be a list');
  if (value.length > GROUP_WORKS_MAX) throw new HttpError(400, 'A group holds at most ' + GROUP_WORKS_MAX + ' works');
  const ids = [];
  for (const raw of value) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!GROUP_ID.test(id)) throw new HttpError(400, 'Group works must name catalogue ids');
    if (ids.includes(id)) throw new HttpError(400, 'A work cannot be listed twice in one group');
    ids.push(id);
  }
  return ids;
}
