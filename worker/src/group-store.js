// Persistence and read-models for collections and categories (Phase F2).
//
// Two rules shape this file.
//
// First: the invariants live in worker/migrations/store/0022_work_groups.sql and are *translated* here, not
// re-implemented and trusted. The checks below exist to answer with a usable sentence before a write is attempted; the
// triggers exist so a code path this file never saw still cannot publish an empty group, file a work under a second
// category, back-stamp a row, or rewrite a membership in place.
//
// Second: membership is by product id, so nothing here can hold a stale name. The studio needed the Phase F1 reverse
// index because a document stores a slug inside its own text; a foreign key either resolves or the row cannot be
// written. Deleting a work therefore *should* succeed here, and the panel reports that the group will lose a work
// before the Owner does it rather than after.
//
// A database without migration 0022 is a real state, the same way 0019 is for the studio and 0021 for the media
// library: reads answer 503 naming the file, and the write guards on the product surface treat an absent table as
// provably empty rather than unknown. The one public entry point is `publicGroupShelves`, which answers a studio page
// with the work ids a shelf holds and is reached only through the catalogue gate the caller already applies.
import { randomToken } from './security.js';
import { HttpError } from './validation.js';
import {
  GROUP_LIST_MAX, GROUP_WORKS_MAX, validateGroupCreate, validateGroupRev,
  validateGroupStatus, validateGroupUpdate, validateGroupWorks, validateGroupId
} from './group-schema.js';

const GROUP_UNAVAILABLE = 'Work groups are unavailable; migration 0022_work_groups.sql has not been applied';

const INTEGRITY_CONFLICTS = [
  [/UNIQUE constraint failed: work_groups\.slug/i, 'This group name is already used'],
  [/UNIQUE constraint failed: work_group_items\.group_id, work_group_items\.position/i, 'Two works claim the same position'],
  [/work group is created as a draft/i, 'A group is created as a draft and published once it names a work'],
  [/work group with no works cannot be published/i, 'This group has no works yet, so publishing it would show an empty section'],
  [/work group update advances its revision/i, 'Another window changed this group first'],
  [/work group cannot be back-stamped/i, 'A group cannot be dated before it was created'],
  [/work carries at most one category/i, 'This work already carries another category'],
  [/work group membership is replaced/i, 'A group membership is replaced rather than rewritten'],
  [/FOREIGN KEY constraint failed/i, 'That group or work is not in the database']
];

function translate(error) {
  if (error instanceof HttpError) return error;
  const text = String((error && error.message) || '');
  for (const [pattern, message] of INTEGRITY_CONFLICTS) {
    if (pattern.test(text)) return new HttpError(409, message);
  }
  return error;
}

function must(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
  return condition;
}

function isMissingGroupTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

// One answer for every entry point: an absent 0022 is stated as a missing capability, never as an empty library of
// groups, because a panel that reads "no groups" would invite the Owner to recreate rows that already exist.
function requireGroups(error) {
  if (isMissingGroupTable(error)) throw new HttpError(503, GROUP_UNAVAILABLE);
  throw translate(error);
}

const newGroupId = () => 'grp-' + randomToken(10);

// The visitor-visibility column is the same predicate listProducts(env, true) uses in worker/src/index.js. Stated in
// SQL beside the join rather than in a second place in JavaScript, so a group's count of what a visitor can actually
// see cannot drift from the catalogue rule that decides it.
const GROUP_SELECT = 'SELECT g.id, g.kind, g.slug, g.title_fa, g.title_en, g.summary_fa, g.summary_en, g.status,'
  + ' g.position, g.created_at, g.updated_at, g.revision,'
  + ' (SELECT count(*) FROM work_group_items i JOIN products p ON p.id = i.product_id'
  + '  WHERE i.group_id = g.id) AS work_count,'
  + ' (SELECT count(*) FROM work_group_items i JOIN products p ON p.id = i.product_id'
  + "  WHERE i.group_id = g.id AND p.hidden = 0 AND p.status IN ('open','ended')) AS visible_count"
  + ' FROM work_groups g';

function shapeGroup(row) {
  return {
    id: row.id,
    kind: row.kind,
    slug: row.slug,
    title: { fa: row.title_fa, en: row.title_en },
    summary: { fa: row.summary_fa || '', en: row.summary_en || '' },
    status: row.status,
    position: Number(row.position) || 0,
    workCount: Number(row.work_count) || 0,
    visibleCount: Number(row.visible_count) || 0,
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function likeNeedle(value) {
  return '%' + String(value).replace(/[\\%_]/g, (match) => '\\' + match) + '%';
}

export async function listGroups(env, filters = {}) {
  const where = [];
  const params = [];
  if (filters.kind === 'collection' || filters.kind === 'category') { where.push('g.kind = ?'); params.push(filters.kind); }
  if (filters.status === 'draft' || filters.status === 'published') { where.push('g.status = ?'); params.push(filters.status); }
  const query = typeof filters.query === 'string' ? filters.query.trim() : '';
  if (query) {
    where.push("(g.slug LIKE ? ESCAPE '\\' OR g.title_fa LIKE ? ESCAPE '\\' OR g.title_en LIKE ? ESCAPE '\\')");
    const needle = likeNeedle(query);
    params.push(needle, needle, needle);
  }
  params.push(GROUP_LIST_MAX);
  let rows;
  try {
    const result = await env.DB.prepare(GROUP_SELECT + (where.length ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY g.kind ASC, g.position ASC, g.updated_at DESC, g.id LIMIT ?').bind(...params).all();
    rows = result.results || [];
  } catch (error) {
    requireGroups(error);
  }
  return rows.map(shapeGroup);
}

// One group with its works, in the Owner's order. The work rows carry the catalogue's own visibility fields because
// "۵ اثر، ۳ تای آن برای بازدیدکننده" is the only honest sentence about a collection that contains a draft or a hidden
// piece, and the panel needs it from the same read the Owner is looking at.
export async function readGroup(env, rawId) {
  const id = validateGroupId(rawId);
  let row;
  let works;
  try {
    row = await env.DB.prepare(GROUP_SELECT + ' WHERE g.id = ?').bind(id).first();
    must(row, 404, 'Work group not found');
    const items = await env.DB.prepare('SELECT i.product_id, i.position, p.slug, p.title, p.status, p.hidden,'
      + " (CASE WHEN p.hidden = 0 AND p.status IN ('open','ended') THEN 1 ELSE 0 END) AS visitor_visible"
      + ' FROM work_group_items i JOIN products p ON p.id = i.product_id WHERE i.group_id = ?'
      + ' ORDER BY i.position ASC, p.display_order ASC').bind(id).all();
    works = (items.results || []).map((item) => ({
      productId: item.product_id,
      slug: item.slug,
      title: item.title,
      status: item.status,
      hidden: Boolean(item.hidden),
      visibleToVisitor: item.visitor_visible === 1,
      position: Number(item.position)
    }));
  } catch (error) {
    requireGroups(error);
  }
  return { group: shapeGroup(row), works };
}

/** The slug a group carries right now, for the write guard that has to know what a rename would strand. */
export async function readGroupSlug(env, rawId) {
  const id = validateGroupId(rawId);
  let row;
  try {
    row = await env.DB.prepare('SELECT slug FROM work_groups WHERE id = ?').bind(id).first();
  } catch (error) {
    requireGroups(error);
  }
  must(row, 404, 'Work group not found');
  return row.slug;
}

export async function createGroup(env, input) {
  const body = validateGroupCreate(input);
  const id = newGroupId();
  const now = Date.now();
  try {
    const known = await knownProductIds(env, body.works);
    const statements = [env.DB.prepare('INSERT INTO work_groups(id, kind, slug, title_fa, title_en, summary_fa, summary_en,'
      + " status, position, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, 1)")
      .bind(id, body.kind, body.slug, body.titleFa, body.titleEn, body.summaryFa, body.summaryEn, body.position, now, now)];
    known.forEach((productId, index) => statements.push(
      env.DB.prepare('INSERT INTO work_group_items(group_id, product_id, position, added_at) VALUES (?, ?, ?, ?)')
        .bind(id, productId, index, now)
    ));
    await env.DB.batch(statements);
  } catch (error) {
    requireGroups(error);
  }
  const { group, works } = await readGroup(env, id);
  return { group, works };
}

// A work the catalogue does not have is refused before anything is written, so a collection never silently arrives
// shorter than the Owner arranged. Order is preserved and unknown names are reported together.
async function knownProductIds(env, ids) {
  if (!ids.length) return [];
  let rows;
  try {
    const found = await env.DB.prepare('SELECT id FROM products WHERE id IN (' + ids.map(() => '?').join(',') + ')')
      .bind(...ids).all();
    rows = new Set((found.results || []).map((row) => row.id));
  } catch (error) {
    requireGroups(error);
  }
  const missing = ids.filter((id) => !rows.has(id));
  must(!missing.length, 400, 'Unknown work in this group: ' + missing.slice(0, 3).join(', ')
    + (missing.length > 3 ? ' و ' + (missing.length - 3) + ' دیگر' : ''));
  return ids;
}

export async function updateGroup(env, rawId, input) {
  const id = validateGroupId(rawId);
  const body = validateGroupUpdate(input);
  const before = await readGroup(env, id);
  must(before.group.revision === body.rev, 409,
    'This group changed since it was loaded (revision ' + before.group.revision + ')');
  const now = Date.now();
  const next = {
    slug: body.slug === undefined ? before.group.slug : body.slug,
    titleFa: body.titleFa === undefined ? before.group.title.fa : body.titleFa,
    titleEn: body.titleEn === undefined ? before.group.title.en : body.titleEn,
    summaryFa: body.summaryFa === undefined ? before.group.summary.fa : body.summaryFa,
    summaryEn: body.summaryEn === undefined ? before.group.summary.en : body.summaryEn,
    position: body.position === undefined ? before.group.position : body.position
  };
  let result;
  try {
    result = await env.DB.prepare('UPDATE work_groups SET slug = ?, title_fa = ?, title_en = ?, summary_fa = ?,'
      + ' summary_en = ?, position = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?')
      .bind(next.slug, next.titleFa, next.titleEn, next.summaryFa, next.summaryEn, next.position, now, id, body.rev)
      .run();
  } catch (error) {
    requireGroups(error);
  }
  must(result.meta && result.meta.changes === 1, 409, 'Another window changed this group first');
  return (await readGroup(env, id)).group;
}

// Publishing is a separate act from editing, and the empty-group trigger is what makes it one: the Owner cannot publish
// a section that would show nothing, and the message says what to do about it. Re-asking for the state a group is
// already in changes nothing and says so, so the route does not record a visibility decision that was not taken.
export async function setGroupStatus(env, rawId, status, rev) {
  const id = validateGroupId(rawId);
  const next = validateGroupStatus(status);
  const revision = validateGroupRev(rev);
  const before = await readGroup(env, id);
  must(before.group.revision === revision, 409,
    'This group changed since it was loaded (revision ' + before.group.revision + ')');
  if (before.group.status === next) return { group: before.group, changed: false };
  let result;
  try {
    result = await env.DB.prepare('UPDATE work_groups SET status = ?, updated_at = ?, revision = revision + 1'
      + ' WHERE id = ? AND revision = ?').bind(next, Date.now(), id, revision).run();
  } catch (error) {
    requireGroups(error);
  }
  must(result.meta && result.meta.changes === 1, 409, 'Another window changed this group first');
  return { group: (await readGroup(env, id)).group, changed: true };
}

// The membership write replaces the whole set in one batch and advances the group's revision, so a reorder from a
// second window collides instead of interleaving, and there is no moment in which the group holds half the new order.
export async function replaceGroupWorks(env, rawId, input) {
  const id = validateGroupId(rawId);
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const unknown = Object.keys(body).filter((key) => key !== 'works' && key !== 'rev');
  must(!unknown.length, 400, 'Unknown group field: ' + unknown[0]);
  const revision = validateGroupRev(body.rev);
  const ids = validateGroupWorks(body.works);
  const before = await readGroup(env, id);
  must(before.group.revision === revision, 409,
    'This group changed since it was loaded (revision ' + before.group.revision + ')');
  must(ids.length <= GROUP_WORKS_MAX, 400, 'A group holds at most ' + GROUP_WORKS_MAX + ' works');
  const known = await knownProductIds(env, ids);
  const now = Date.now();
  const statements = [
    env.DB.prepare('DELETE FROM work_group_items WHERE group_id = ?').bind(id),
    env.DB.prepare('UPDATE work_groups SET updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?')
      .bind(now, id, revision)
  ];
  known.forEach((productId, index) => statements.push(
    env.DB.prepare('INSERT INTO work_group_items(group_id, product_id, position, added_at) VALUES (?, ?, ?, ?)')
      .bind(id, productId, index, now)
  ));
  try {
    await env.DB.batch(statements);
  } catch (error) {
    requireGroups(error);
  }
  const after = await readGroup(env, id);
  return { group: after.group, works: after.works, changed: after.works.length !== before.works.length
    || after.works.some((work, index) => !before.works[index] || before.works[index].productId !== work.productId) };
}

export async function deleteGroup(env, rawId, rev) {
  const id = validateGroupId(rawId);
  const revision = validateGroupRev(rev);
  const before = await readGroup(env, id);
  must(before.group.revision === revision, 409,
    'This group changed since it was loaded (revision ' + before.group.revision + ')');
  let result;
  try {
    result = await env.DB.prepare('DELETE FROM work_groups WHERE id = ? AND revision = ?').bind(id, revision).run();
  } catch (error) {
    requireGroups(error);
  }
  must(result.meta && result.meta.changes === 1, 409, 'Another window changed this group first');
  return before.group;
}

// Which groups name each work, in one read for the whole products panel. Bounded and honest about the bound, the way
// the Phase F1 studio index is: `complete: false` means the panel may show a shorter line than the truth, and says so,
// rather than showing "بدون مجموعه" beside a work that is in one.
const MEMBERSHIP_SCAN = 4000;

export async function groupMembershipIndex(env) {
  let rows;
  try {
    const found = await env.DB.prepare('SELECT i.product_id, g.id, g.kind, g.slug, g.title_fa, g.title_en, g.status,'
      + ' i.position FROM work_group_items i JOIN work_groups g ON g.id = i.group_id'
      + " ORDER BY CASE g.kind WHEN 'collection' THEN 0 ELSE 1 END ASC, g.position ASC, i.position ASC LIMIT ?")
      .bind(MEMBERSHIP_SCAN + 1).all();
    rows = found.results || [];
  } catch (error) {
    // The same answer every other group read gives: an unapplied 0022 is a missing capability, not a library of
    // nothing, and a panel that guessed "no works are filed" would invite the Owner to re-create rows that exist.
    requireGroups(error);
  }
  const complete = rows.length <= MEMBERSHIP_SCAN;
  const list = rows.slice(0, MEMBERSHIP_SCAN);
  const memberships = Object.create(null);
  for (const row of list) {
    if (!memberships[row.product_id]) memberships[row.product_id] = [];
    memberships[row.product_id].push({
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      title: { fa: row.title_fa, en: row.title_en },
      status: row.status,
      position: Number(row.position) || 0
    });
  }
  return { available: true, memberships, rows: list.length, groups: new Set(list.map((row) => row.id)).size, complete };
}

// The visitor's projection of a group: which works belong to it, in the Owner's order, for the published groups only.
// This returns ids rather than shaped products on purpose — the caller already holds the authorised catalogue from
// listProducts(env, true), and resolving against that map means the page cannot show a work the catalogue itself would
// hide, and the visibility predicate is not stated a second time where it could drift from the first.
//
// An absent 0022 answers an empty map here, which is the one place this module does not raise the 503 the Owner-side
// reads raise. A published page must not fail because a shelf cannot be read: the block renders its empty state, and
// the group panel already tells the Owner, in Persian, that the migration is missing.
export async function publicGroupShelves(env, slugs) {
  const names = (Array.isArray(slugs) ? slugs : []).filter((slug) => typeof slug === 'string' && slug);
  if (!names.length) return {};
  let rows;
  try {
    const found = await env.DB.prepare('SELECT g.id, g.slug, g.title_fa, g.title_en, i.product_id'
      + ' FROM work_groups g JOIN work_group_items i ON i.group_id = g.id'
      + " WHERE g.status = 'published' AND g.slug IN (" + names.map(() => '?').join(',') + ')'
      + ' ORDER BY g.slug ASC, i.position ASC, g.id ASC').bind(...names).all();
    rows = found.results || [];
  } catch (error) {
    if (isMissingGroupTable(error)) return {};
    throw translate(error);
  }
  const shelves = Object.create(null);
  for (const row of rows) {
    let shelf = shelves[row.slug];
    if (!shelf) {
      shelf = { slug: row.slug, title: { fa: row.title_fa || '', en: row.title_en || '' }, works: [] };
      shelves[row.slug] = shelf;
    }
    if (!shelf.works.includes(row.product_id)) shelf.works.push(row.product_id);
  }
  return shelves;
}

// The single-work read the guards and the product detail use, so one scan can answer a whole panel load.
export function membershipsFromIndex(index, productId) {
  if (!index || index.available !== true) return { available: false, collections: [], categories: [], complete: true };
  const list = (index.memberships && index.memberships[String(productId || '')]) || [];
  return {
    available: true,
    collections: list.filter((item) => item.kind === 'collection'),
    categories: list.filter((item) => item.kind === 'category'),
    complete: index.complete === true
  };
}
