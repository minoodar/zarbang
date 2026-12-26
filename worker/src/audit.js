const ACTIONS = new Set([
  'admin.setup', 'admin.login', 'admin.logout', 'admin.password.change', 'admin.password.local_recovery', 'admin.totp.start',
  'admin.totp.change', 'admin.recovery.regenerate', 'admin.session.logout_all',
  'admin.security.failed', 'admin.security.throttled',
  'product.create', 'product.update', 'product.hide', 'product.delete',
  'page.update', 'settings.update', 'content.update', 'site_mode.update', 'ops.update', 'gateway.update', 'entry.status.update', 'entry.delete',
  'terms.draft.update', 'terms.publish', 'terms.restore',
  'auction.tariff.publish', 'auction.tariff.retire', 'auction.lot.configure', 'auction.lot.open', 'auction.lot.close',
  'auction.decision.record', 'auction.settlement.compute', 'auction.settlement.reconcile', 'auction.capture.record',
  'auction.deposit.credit', 'auction.refund.record', 'auction.join', 'auction.bid',
  'fulfilment.order.create', 'fulfilment.order.prepare', 'fulfilment.order.ship', 'fulfilment.order.deliver',
  'fulfilment.order.cancel', 'fulfilment.delivery.save', 'fulfilment.delivery.erase',
  'studio.page.create', 'studio.page.update', 'studio.page.publish', 'studio.page.unpublish',
  'studio.page.status', 'studio.page.restore', 'studio.page.delete'
]);
// 'page' is the shipped markdown page surface and 'studio' is the Phase D document store; keeping them apart means an
// audit reader can tell a legal-text edit from a layout publish without parsing the action name.
const TYPES = new Set(['admin', 'product', 'page', 'settings', 'gateway', 'entry', 'session', 'terms', 'auction', 'fulfilment', 'studio']);

/** Only fixed action names and opaque internal IDs are accepted. Never pass request bodies here. */
export async function audit(env, action, entityType, entityId = null) {
  if (!ACTIONS.has(action) || !TYPES.has(entityType)) throw new TypeError('Audit event is not allowlisted');
  const id = entityId == null ? null : String(entityId);
  if (id && !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new TypeError('Audit entity id must be an opaque internal id');
  await env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .bind(action, entityType, id, Date.now()).run();
}
