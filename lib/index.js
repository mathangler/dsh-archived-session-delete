/**
 * dsh-archived-session-delete — host half.
 *
 * A Cordis plugin row (`name: 'archived-session-delete'`) that publishes one RPC
 * channel on the platform's Connection service and dispatches its endpoints onto
 * the method map from `host-core.js`.
 *
 * Why an RPC channel instead of a hand-rolled `webServer` route: `Connection`
 * already owns the whole transport story for plugin channels — the `/api` mount,
 * the Host/Origin authority check, the browser credential check, JSON request and
 * response envelopes with `rpcId` correlation, endpoint-segment validation, and
 * the `{ ok, value } | { ok: false, error }` result shape. Registering a raw
 * route meant re-implementing all of it here (method guard, content-type guard,
 * endpoint routing, body ceiling, JSON parsing, envelope), and every one of those
 * hand-written pieces was a place to drift from the platform. The shipped
 * `@deepseek-ai/dsh-timeline` uses this exact seam, and the client half now calls
 * `connection.rpc.call`, so both ends speak one protocol.
 *
 * What the channel does NOT do for us: it authenticates the caller but does not
 * decide whether that caller should be allowed to delete files. `admit` admits
 * any live Peer, so every handler here first requires
 * `peer.principal.kind === 'owner'`. Only the local owner may touch sessions.
 *
 * Earlier history, kept because it explains why this file has no URL handling:
 * `0.2.3` removed `connection.requestRejection(req)`, whose replacement
 * `connection.admit()` throws "cannot get property connection.authentication
 * without inject" for a plugin that has not injected that nested service. Both
 * are gone; the transport fence is now the channel's own.
 *
 * No `shell` service is injected. Earlier revisions ran PowerShell text through
 * `ctx.shell`, which is wrong on every platform but Windows: that seam is an
 * *abstract bash executor*, composed as `bash -c` on macOS/Linux and as
 * `pwsh -Command` only on win32. The filesystem work lives in `host-core.js` on
 * `node:fs`, so the three platforms run one identical code path.
 *
 * @module dsh-archived-session-delete
 */
import { createHandlers } from './host-core.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Cordis plugin name reported to the loader. */
const name = 'archived-session-delete';

/**
 * `webServer` is the local half this plugin cannot work without; `connection` is
 * awaited separately so a composition without it degrades to "the channel never
 * appears" instead of the whole row failing to activate.
 */
const inject = ['webServer'];

/** Absolute RPC channel owned by this plugin; must match the client half. */
const CHANNEL = '/archived-session-delete';

/** Arguments are small JSON objects; anything larger is not a real request. */
const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Endpoints this channel answers; anything else is refused. */
const ENDPOINTS = Object.freeze(['inspect', 'orphans', 'delete', 'cleanupScan', 'cleanupDelete']);

/** The owner-only refusal shared by every endpoint. */
const forbidden = () => ({
  ok: false,
  error: {
    code: 'archived-session-delete/forbidden',
    message: 'only the local owner may inspect or delete sessions and files',
    details: {},
  },
});

/** A business or transport refusal in the channel's result shape. */
const refuse = (code, message) => ({ ok: false, error: { code, message, details: {} } });

/**
 * The DSH home directory: `$DSH_HOME`, else `<homedir>/.dsh`. Passed to the
 * handlers as a resolver, so a changed environment is honoured per call without
 * a restart.
 */
function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return join(homedir(), '.dsh');
}

/**
 * Cordis plugin body.
 * @param ctx - the plugin's Cordis context.
 */
function apply(ctx) {
  const handlers = createHandlers(ctx, {
    dshHome: resolveDshHome,
    /**
     * Tell Session-list consumers that this session is gone.
     *
     * `api-session/removed` is the platform's own signal for this (the shipped
     * Session controller emits it from its `session/disposed` listener, and the
     * browser side answers it with `handleSessionRemoved`). Clearing the archive
     * flag alone is not enough: the archive set is what HID the row, so a
     * client that still holds its summary would render it in the ungrouped
     * bucket. Announcing the removal first is what keeps it from surviving.
     */
    emitRemoved: (sessionId) => ctx.emit('api-session/removed', sessionId),
  });

  // DSH announces every permanently deleted member (including partial successes
  // and deletions initiated by other callers). The handler advances the plugin's
  // file-cleanup generation; on 0.4.1-alpha.2 the Session Controller also
  // broadcasts api-session/removed itself, so the plugin only announces on older
  // runtimes. Older still simply never emit this event.
  if (typeof ctx.on === 'function') {
    ctx.on('workspace/session-deleted', (request) => {
      const sessionIds = request !== null && request !== undefined && Array.isArray(request.sessionIds)
        ? request.sessionIds
        : [];
      if (sessionIds.length === 0) return undefined;
      return handlers.workspaceSessionsDeleted({ sessionIds }).then(
        (result) => {
          if (result !== null && result !== undefined && result.ok === false
            && ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
            ctx.logger.warn('archived-session-delete: post-delete cleanup failed: ' + String(result.error || 'unknown error'));
          }
        },
        (error) => {
          if (ctx.logger !== undefined && typeof ctx.logger.warn === 'function') {
            ctx.logger.warn('archived-session-delete: workspace/session-deleted cleanup failed: '
              + String(error && error.message ? error.message : error));
          }
        },
      );
    });
  }

  // The sub-fiber waits for `connection`; the row itself only needs `webServer`,
  // so a Host composition without Connection still activates and simply serves
  // no channel.
  ctx.inject(['connection'], (scope) => {
    scope.connection.rpc.handle(CHANNEL, async (endpoint, payload, signal, peer) => {
      // Authenticated is not the same as authorized: the channel admits any live
      // Peer, and this channel deletes files. Only the device owner gets in.
      if (peer === undefined || peer === null || peer.principal?.kind !== 'owner') return forbidden();
      if (!ENDPOINTS.includes(endpoint)) {
        return refuse('archived-session-delete/unknown-endpoint', 'unknown endpoint: ' + String(endpoint));
      }
      if (payload !== undefined && payload !== null && typeof payload !== 'object') {
        return refuse('archived-session-delete/bad-payload', 'payload must be a JSON object');
      }
      let encoded;
      try {
        encoded = JSON.stringify(payload ?? {});
      } catch (error) {
        return refuse('archived-session-delete/bad-payload', 'payload is not JSON-serializable');
      }
      if (encoded.length > MAX_PAYLOAD_BYTES) {
        return refuse('archived-session-delete/too-large', 'payload exceeds ' + MAX_PAYLOAD_BYTES + ' bytes');
      }
      if (signal !== undefined && signal.aborted === true) {
        return refuse('archived-session-delete/aborted', 'request was cancelled');
      }
      try {
        // Read-only endpoints use `options.signal` to stop on client abort;
        // delete endpoints intentionally ignore it so a deletion is never cut
        // short halfway through.
        return { ok: true, value: await handlers[endpoint](payload ?? {}, { signal }) };
      } catch (error) {
        // Contract kept from the HTTP era: a BUSINESS failure (a rejected id, an
        // unreadable log, a filesystem refusal) rides the success envelope as
        // `{ ok: false, error }`, so the client shows the reason in its notice
        // area. Only transport, authorization and payload faults use the channel
        // error above. A thrown handler would otherwise reach the bridge as a
        // plain 500 text response.
        const value = { ok: false, error: String(error && error.message ? error.message : error) };
        if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
          value.code = error.code;
        }
        return { ok: true, value };
      }
    });
  });
}

export { apply, inject, name, CHANNEL };
