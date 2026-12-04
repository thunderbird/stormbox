/**
 * Email body fetch. JMAP Email/get with bodyStructure + textBody +
 * htmlBody + attachments + body properties + fetchTextBodyValues +
 * fetchHTMLBodyValues. Persists body_parts (full MIME tree) and
 * body_values (decoded text/html), keyed by part_id.
 *
 * Truncated bodyValues come back from the server; we record
 * is_truncated so the UI can fall back to a blob download for the
 * complete content.
 */

import { DB_RPC } from '../../../db/protocol';
import { wlog } from '../../../db/worker-log';
import { normalizeContentId, referencedInlineImageContentIds } from '../../../utils/message-content-ids';
import { isInlineRasterType } from '../../../utils/raster-images';
import { JMAP_CAPS, type JmapTransport } from './transport';
import { callJmap, pickResponse } from './invoke';

const BODY_PROPERTIES = [
  'id', 'blobId', 'threadId', 'mailboxIds', 'keywords',
  'bodyStructure', 'textBody', 'htmlBody', 'attachments',
  // bodyValues is the keyed map that fetchTextBodyValues /
  // fetchHTMLBodyValues populates. Stalwart only includes it in the
  // response when it's explicitly listed as a requested property.
  'bodyValues',
];

const BODY_PART_PROPERTIES = [
  'partId', 'blobId', 'size', 'name', 'type', 'charset',
  'disposition', 'cid', 'language', 'location', 'subParts',
];

const MAX_BODY_VALUE_BYTES = 256 * 1024;
const MAX_IMAGE_PRELOAD_BODIES = 10;
const MAX_IMAGE_PRELOAD_REQUESTS = 8;
const MAX_IMAGE_PRELOAD_BYTES = 4 * 1024 * 1024;
let imagePreloadRunning = false;

/**
 * Fetch and persist the body for a list of messages. Caller passes the
 * remote ids; we resolve to local message rows and write body_parts +
 * body_values + (re)write the inline attachment metadata.
 * The image preload option accepts a boolean or a set of remote message IDs.
 */
export async function fetchEmailBodies({
  transport, account, handlers, remoteIds,
  maxBodyValueBytes = MAX_BODY_VALUE_BYTES,
  useWebSocket = false,
  preloadImages = true as boolean | ReadonlySet<string>,
}) {
  if (!remoteIds?.length) {
    return { fetched: 0 };
  }
  const result = await callJmap(transport, {
    using: [JMAP_CAPS.CORE, JMAP_CAPS.MAIL],
    methodCalls: [[
      'Email/get',
      {
        accountId: account.remote_account_id,
        ids: remoteIds,
        properties: BODY_PROPERTIES,
        bodyProperties: BODY_PART_PROPERTIES,
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
        ...(Number.isSafeInteger(maxBodyValueBytes) && maxBodyValueBytes >= 0
          ? { maxBodyValueBytes }
          : {}),
      },
      'gb1',
    ]],
    useWebSocket,
  });
  const list = pickResponse(result, 'Email/get')?.list ?? [];
  if (list.length === 0) {
    return { fetched: 0, emails: [] };
  }
  for (const email of list) {
    const bvKeys = Object.keys(email.bodyValues ?? {});
    wlog.info(
      'jmap-bodies',
      `email=${email.id} bodyStructure.type=${email.bodyStructure?.type} subParts=${email.bodyStructure?.subParts?.length ?? 0} textBody.parts=${(email.textBody ?? []).length} htmlBody.parts=${(email.htmlBody ?? []).length} bodyValues.keys=${bvKeys.join(',') || '(none)'}`,
    );
  }
  const bodies = await persistBodies({ account, emails: list, handlers });
  if (preloadImages && bodies.length <= MAX_IMAGE_PRELOAD_BODIES) {
    const eligible = preloadImages === true
      ? bodies
      : bodies.filter((body) => preloadImages.has(body.remoteId));
    if (eligible.length > 0 && !imagePreloadRunning) {
      void preloadInlineImages(transport, account.remote_account_id, eligible).catch((err) => {
        wlog.warn('jmap-bodies', 'inline image preload failed', err);
      });
    }
  }
  return { fetched: list.length, emails: list };
}

async function persistBodies({ account, emails, handlers }) {
  const bodies = [];
  for (const email of emails) {
    const parts = [];
    const values = [];

    const textPartIds = new Set((email.textBody ?? []).map((p) => p.partId));
    const htmlPartIds = new Set((email.htmlBody ?? []).map((p) => p.partId));
    const attachmentPartIds = new Set((email.attachments ?? []).map((p) => p.partId));

    // partId -> MIME media type, captured from the body structure walk so
    // body values can be classified by their actual content type rather
    // than by list membership. A plaintext-only message lists its single
    // text/plain part in BOTH textBody and htmlBody (RFC 8621: htmlBody
    // falls back to the text part when no text/html alternative exists),
    // so keying off htmlBody alone misfiles plaintext as HTML and the
    // viewer then renders it through the HTML iframe, collapsing every
    // newline into one unformatted block (issue #25).
    const mediaTypeByPartId = new Map<string, string>();

    let position = 0;
    walkParts(email.bodyStructure, null, (part, parentPartId) => {
      const partId = part.partId ?? null;
      if (partId != null && part.type) {
        mediaTypeByPartId.set(partId, String(part.type).toLowerCase());
      }
      parts.push({
        partId: partId ?? `idx-${position}`,
        position,
        blobId: part.blobId ?? null,
        parentPartId,
        mediaType: part.type ?? null,
        charset: part.charset ?? null,
        name: part.name ?? null,
        disposition: part.disposition ?? null,
        cid: part.cid ? part.cid.replace(/^<|>$/g, '') : null,
        language: Array.isArray(part.language) ? JSON.stringify(part.language) : (part.language ?? null),
        location: part.location ?? null,
        size: part.size ?? null,
        isBodyText: textPartIds.has(partId),
        isBodyHtml: htmlPartIds.has(partId),
        isAttachment: attachmentPartIds.has(partId),
        isInline: part.disposition === 'inline',
        rawJson: JSON.stringify(part),
      });
      position += 1;
    });

    const bodyValues = email.bodyValues ?? {};
    for (const [partId, payload] of Object.entries(bodyValues) as Array<[string, any]>) {
      const mediaType = mediaTypeByPartId.get(partId) ?? '';
      let kind: 'html' | 'text';
      if (mediaType === 'text/html') {
        kind = 'html';
      } else if (mediaType === 'text/plain') {
        kind = 'text';
      } else {
        // No usable media type (truncated/odd structure): only treat as
        // HTML when the part is exclusively in the htmlBody list.
        kind = htmlPartIds.has(partId) && !textPartIds.has(partId) ? 'html' : 'text';
      }
      const value = payload?.value ?? '';
      values.push({
        partId,
        kind,
        value,
        isTruncated: !!payload?.isTruncated,
        byteSize: new Blob([value]).size,
      });
    }
    bodies.push({
      remoteId: email.id,
      parts,
      values,
    });
  }
  await handlers[DB_RPC.MESSAGE_BODY_PERSIST_BATCH]({
    accountId: account.id,
    bodies,
  });
  return bodies;
}

async function preloadInlineImages(
  transport: Pick<JmapTransport, 'downloadBlob'>,
  accountId: string,
  bodies: Awaited<ReturnType<typeof persistBodies>>,
) {
  imagePreloadRunning = true;
  try {
    // Let the body RPC reply before scanning HTML or starting network work.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    let remainingBytes = MAX_IMAGE_PRELOAD_BYTES;
    let remainingRequests = MAX_IMAGE_PRELOAD_REQUESTS;
    const requested = new Set<string>();
    for (const { parts, values } of bodies) {
      const candidates = new Map<string, (typeof parts)[number]>();
      for (const part of parts) {
        if (!part.isAttachment || !part.cid || !part.blobId || !isInlineRasterType(part.mediaType)) continue;
        if (!Number.isSafeInteger(part.size) || part.size <= 0 || part.size > remainingBytes) continue;
        candidates.set(normalizeContentId(part.cid), part);
      }
      if (candidates.size === 0) continue;
      const htmlByPartId = new Map(values
        .filter((value) => value.kind === 'html')
        .map((value) => [value.partId, value.value]));
      const firstHtmlPart = parts.find((part) => htmlByPartId.has(part.partId));
      const html = htmlByPartId.get(firstHtmlPart?.partId);
      if (typeof html !== 'string') continue;
      for (const cid of referencedInlineImageContentIds(html)) {
        const part = candidates.get(cid);
        if (!part || part.size > remainingBytes) continue;
        const type = part.mediaType.trim().toLowerCase();
        const name = part.name || 'blob';
        const key = JSON.stringify([part.blobId, type, name]);
        if (requested.has(key)) continue;
        requested.add(key);
        remainingBytes -= part.size;
        remainingRequests -= 1;
        // Consume the response so the browser can cache the complete blob.
        await transport.downloadBlob({ accountId, blobId: part.blobId, type, name, maxBytes: part.size })
          .catch(() => {});
        if (remainingRequests === 0 || remainingBytes === 0) return;
      }
    }
  } finally {
    imagePreloadRunning = false;
  }
}

function walkParts(part, parentPartId, visit) {
  if (!part) return;
  visit(part, parentPartId);
  for (const child of part.subParts ?? []) {
    walkParts(child, part.partId ?? null, visit);
  }
}

