<script setup lang="ts">
import { t } from '../i18n/messages';
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  useId,
  watch,
} from 'vue';
import DOMPurify from 'dompurify';
import { useElementSize, useMediaQuery } from '@vueuse/core';
import {
  ArrowLeft,
  ChevronDown,
  Clock,
  Moon,
  Sun,
  Trash2,
} from '@lucide/vue';

import { useMessageAttachments } from '../composables/useMessageAttachments';
import { useMessageTags } from '../composables/useMessageTags';
import { requestTagManager } from '../composables/useTagManagerRequest';
import { invokeThunderbirdShortcut } from '../composables/useThunderbirdShortcuts';
import { useComposeStore } from '../stores/compose-store';
import { useMailStore } from '../stores/mail-store';
import { useSettingsStore } from '../stores/settings-store';
import {
  ALLOWED_URI_REGEXP,
  BODY_THEME_COLORS,
  BOLT_BODY_BACKGROUND,
  IFRAME_SANDBOX,
  INLINE_CID_ATTRIBUTE,
  buildMessageSrcDoc,
  isInlineImageType,
  normalizeContentId,
  referencedInlineImageContentIds,
  sanitizeMessageDocument,
  sanitizeMessageHtml,
} from '../utils/message-html';
import { adaptHtmlForDarkMode } from '../utils/dark-email';
import { formatAddressList } from '../utils/address-parse';
import { titleWithShortcut, type ShortcutAction } from '../constants/shortcuts';
import { plaintextToHtml } from '../utils/plaintext-html';
import type { BodyAttachmentRow } from '../types';
import { shortFrom } from '../utils/sender-avatar';
import { isScheduledMessage } from '../utils/scheduled-message';
import archiveIcon from '../assets/icons/tb-folder-archive.svg?raw';
import junkIcon from '../assets/icons/tb-folder-spam.svg?raw';
import forwardIcon from '../assets/icons/tb-forward.svg?raw';
import replyIcon from '../assets/icons/tb-reply.svg?raw';
import replyAllIcon from '../assets/icons/tb-reply-all.svg?raw';
import AppIconButton from './AppIconButton.vue';
import MaximizeButton from './MaximizeButton.vue';
import MessageAttachmentBar from './MessageAttachmentBar.vue';
import MessageAttachmentPreviews from './MessageAttachmentPreviews.vue';
import MessageTagChip from './MessageTagChip.vue';
import MessageTagStack from './MessageTagStack.vue';
import TagPickerPopover, { type PopoverAnchor } from './TagPickerPopover.vue';

// Minimum logical width we lay HTML email out at before scaling down.
// Reflowing typical marketing HTML below this gets visually messy
// (image-heavy headers collapse, multi-column tables stack awkwardly,
// inline buttons overlap). Below this shell width we therefore treat
// content as if it has at least this width and apply CSS zoom to fit,
// even when scrollWidth would technically not overflow.
const MIN_EMAIL_LAYOUT_WIDTH = 400;

const props = withDefaults(defineProps<{ maximized?: boolean }>(), { maximized: false });
const emit = defineEmits<{ toggleMaximized: [] }>();
const messageViewEl = ref<HTMLElement | null>(null);
const { height: messageViewHeight } = useElementSize(messageViewEl, undefined, { box: 'border-box' });
const toolbarEl = ref<HTMLElement | null>(null);
const scheduledBannerEl = ref<HTMLElement | null>(null);
const attachmentBarEl = ref<HTMLElement | null>(null);
const { height: toolbarHeight } = useElementSize(toolbarEl, undefined, { box: 'border-box' });
const { height: scheduledBannerHeight } = useElementSize(scheduledBannerEl, undefined, { box: 'border-box' });
const { height: attachmentBarHeight } = useElementSize(attachmentBarEl, undefined, { box: 'border-box' });
const bodyScrollEl = ref<HTMLElement | null>(null);
watch(() => props.maximized, async (maximized) => {
  if (!maximized) return;
  await nextTick();
  if (!messageViewEl.value?.contains(document.activeElement)) {
    messageViewEl.value?.focus({ preventScroll: true });
  }
});

let sizeChange = 0;
let fitIframe: (() => void) | null = null;
async function toggleMaximized() {
  const messageId = mailStore.selectedMessageId;
  const bodyEl = bodyScrollEl.value;
  const scrollRange = bodyEl ? bodyEl.scrollHeight - bodyEl.clientHeight : 0;
  const progress = scrollRange > 0 && bodyEl ? bodyEl.scrollTop / scrollRange : 0;
  const frame = iframeRef.value as HTMLIFrameElement | null;
  const frameDoc = frame?.contentDocument;
  const bodyTop = bodyEl?.getBoundingClientRect().top ?? 0;
  const frameTop = frame?.getBoundingClientRect().top ?? 0;
  const bodyBottom = bodyEl?.getBoundingClientRect().bottom ?? 0;
  const anchor = [...(frameDoc?.body.querySelectorAll('*') ?? [])].find((element) => {
    if (element.childElementCount) return false;
    const rect = element.getBoundingClientRect();
    return rect.height > 0 && rect.bottom + frameTop > bodyTop && rect.top + frameTop < bodyBottom;
  });
  const anchorOffset = anchor ? frameTop + anchor.getBoundingClientRect().top - bodyTop : 0;
  const change = ++sizeChange;
  emit('toggleMaximized');
  await nextTick();
  fitIframe?.();
  await nextTick();
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    if (change === sizeChange && messageId === mailStore.selectedMessageId && bodyEl?.isConnected) {
      if (anchor?.isConnected && frame?.isConnected) {
        bodyEl.scrollTop += frame.getBoundingClientRect().top + anchor.getBoundingClientRect().top
          - bodyEl.getBoundingClientRect().top - anchorOffset;
      } else {
        bodyEl.scrollTop = progress * (bodyEl.scrollHeight - bodyEl.clientHeight);
      }
    }
  }));
}

const mailStore = useMailStore();
const composeStore = useComposeStore();
const settingsStore = useSettingsStore();
const shortcutScheme = computed(() => settingsStore.get('shortcutScheme'));
/** Toolbar title with the key the active scheme binds, e.g. `Reply (R)`. */
function actionTitle(label: string, action: ShortcutAction): string {
  return props.maximized ? label : titleWithShortcut(label, action, shortcutScheme.value);
}

function onReadingKeyDown(event: KeyboardEvent) {
  if (!props.maximized || event.key !== 'Escape' || event.defaultPrevented
    || composeStore.isExpanded || tagMenuAnchor.value
    || messageViewEl.value?.querySelector('[role="dialog"], details[open]')) return;
  event.preventDefault();
  void toggleMaximized();
}

const htmlShellRef = ref(null);
const iframeRef = ref<HTMLIFrameElement | null>(null);
const iframeSrcDoc = ref('');
const iframeHeight = ref(120);
const iframeReady = ref(false);
const resolvedCidPartIds = ref<ReadonlySet<string>>(new Set());
const cidResolutionSettled = ref(false);
const effectiveColorScheme = ref(getEffectiveColorScheme());
// Allow the user to disable dark mode in the message view only,
// independently of the global theme toggle. Resets when the open message
// changes so it's not a sticky preference.
const forceLightBody = ref(false);

// App theme, unless this one message has been escaped to light.
const bodyColorScheme = computed(() =>
  (effectiveColorScheme.value === 'dark' && forceLightBody.value)
    ? 'light'
    : effectiveColorScheme.value);
const iframeBackground = computed(() => {
  const scheme = bodyColorScheme.value === 'dark' ? 'dark' : 'light';
  return settingsStore.get('palette') === 'bolt'
    ? BOLT_BODY_BACKGROUND[scheme]
    : BODY_THEME_COLORS[scheme].background;
});

const body = computed(() => mailStore.messageBody);
// null while the body is still loading; a (possibly empty) object once the
// load completes. Used to show the loading placeholder only while loading,
// not for a message that has genuinely no body content.
const bodyLoaded = computed(() => body.value != null);

// Render plaintext bodies the way Thunderbird Desktop does: keep the
// original line breaks/whitespace (white-space: pre-wrap), linkify URLs
// and addresses, and tag quoted lines. The converter only emits escaped
// text plus our own anchor/span tags, but we still sanitize for defence
// in depth (and to keep target/rel on the generated links).
const textHtml = computed(() => {
  const raw = body.value?.text;
  if (!raw) return '';
  return DOMPurify.sanitize(plaintextToHtml(raw), {
    ALLOWED_URI_REGEXP,
    ADD_ATTR: ['target'],
  });
});
// The open message is resolved by the store from the folder it was
// opened in, so a message read from any list column shows here.
const message = computed(() => mailStore.openMessage ?? null);
const selectedMessageId = computed(() => mailStore.selectedMessageId);
const compactHeader = useMediaQuery('(max-width: 639px)');
const headerExpanded = ref(false);
const metadataExpanded = computed(() => !compactHeader.value || headerExpanded.value);
const metadataId = useId();
const metadataEl = ref<HTMLDListElement | null>(null);
watch(compactHeader, (compact) => {
  if (compact) return;
  const active = document.activeElement;
  if (active === metadataEl.value || active === messageViewEl.value?.querySelector('.message-view__details-toggle')) {
    bodyScrollEl.value?.focus({ preventScroll: true });
  }
});
const senderText = computed(() => metadataExpanded.value
  ? message.value?.from_text || t('messageView.noSender')
  : shortFrom(message.value?.from_text));
const headerDetailsLabel = computed(() => headerExpanded.value ? t('messageView.hideMessageDetails') : t('messageView.showMessageDetails'));
watch(selectedMessageId, () => {
  headerExpanded.value = false;
  if (metadataEl.value) metadataEl.value.scrollTop = 0;
});
function toggleHeaderDetails() {
  headerExpanded.value = !headerExpanded.value;
  if (metadataEl.value) metadataEl.value.scrollTop = 0;
}
/** Folder the open message was opened from; folder-specific actions act on it. */
const messageSource = computed(() => ({ sourceFolderId: mailStore.openMessageFolderId }));
const messageAccountId = computed(() => message.value?.account_id ?? null);

// Tags on the open message (MK-6.5): the tag stack in the toolbar opens
// the tag menu, and the header lists the tags as removable chips. The
// single-column layout has no row hover, so this is where a phone user
// tags a single message.
const { definitions: tagDefinitions, tagsFor } = useMessageTags();
const messageTags = computed(() => tagsFor(message.value));
const messageTagTargets = computed(() => (message.value ? [message.value] : []));
const canTagMessage = computed(() => message.value != null && !isScheduledMessage(message.value));

// The toolbar's tag stack opens the menu as a popover: the header sits in
// an overflow-hidden article, which would clip an inline dropdown.
const tagMenuButton = ref<InstanceType<typeof AppIconButton> | null>(null);
const tagMenuTrigger = computed<HTMLElement | null>(() => (tagMenuButton.value?.$el as HTMLElement | undefined) ?? null);
const tagMenuAnchor = ref<PopoverAnchor | null>(null);
const tagStackLabel = computed(() => (
  messageTags.value.length === 0 ? t('messageView.tag') : t('messageView.tags2', { value1: messageTags.value.map((tag) => tag.name).join(', ') })
));
function toggleTagMenu() {
  if (tagMenuAnchor.value) {
    tagMenuAnchor.value = null;
    return;
  }
  const rect = tagMenuTrigger.value?.getBoundingClientRect();
  if (!rect) return;
  tagMenuAnchor.value = {
    top: rect.top, left: rect.left, width: rect.width, height: rect.height,
  };
}
function closeTagMenu() {
  tagMenuAnchor.value = null;
}
// A different message (or none) closes the menu with the row it was for.
watch(() => message.value?.id, closeTagMenu);

async function setMessageTag(keyword: string, on: boolean) {
  if (!message.value) return;
  await mailStore.setTagsMany(
    [message.value.id],
    on ? { add: [keyword] } : { remove: [keyword] },
    messageSource.value,
  );
}

async function clearMessageTags() {
  if (!message.value) return;
  await mailStore.clearTagsMany([message.value.id], { ...messageSource.value, rows: [message.value] });
}

function manageTags() {
  closeTagMenu();
  requestTagManager();
}

const attachmentParts = computed(() => (
  Array.isArray(body.value?.attachments) ? body.value.attachments : []
));
const {
  rows: attachmentRows,
  preview: previewAttachment,
  download: downloadAttachment,
  retry: retryAttachment,
} = useMessageAttachments({
  messageId: selectedMessageId,
  accountId: messageAccountId,
  attachments: attachmentParts,
  resolvedCidPartIds,
  cidResolutionSettled,
});
watch([attachmentRows, messageViewEl], () => {
  attachmentBarEl.value = messageViewEl.value?.querySelector<HTMLElement>('.message-attachment-bar') ?? null;
}, { flush: 'post' });

/**
 * The message's Cc and Bcc recipients, so the audience is visible before
 * replying (CS-2.7). There is no `cc_text` column, and there should not be:
 * the addresses are already cached one per row, which is the form Reply All
 * needs anyway. Bcc is only ever present on the user's own copy (drafts,
 * scheduled, Sent); the server strips the header before delivery (RFC 8621
 * §7.5), so a received message has none to show.
 */
function addressText(kind: 'cc' | 'bcc') {
  return formatAddressList(
    mailStore.selectedMessageAddresses
      .filter((row) => row.kind === kind && row.email)
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ ...(row.name ? { name: row.name } : {}), email: row.email })),
  );
}
const ccText = computed(() => addressText('cc'));
const bccText = computed(() => addressText('bcc'));

let resizeObserver = null;
let iframeMeasurementCleanup = null;
let themeMediaQuery = null;
let themeMutationObserver = null;
let initializedDocument: Document | null = null;
const renderToken = ref(0);
let fillInlineImages: ((doc: Document) => Promise<void>) | undefined;

type InlineImagePart = BodyAttachmentRow & { blob_id: string };

function cidImageCandidates(parts: BodyAttachmentRow[]) {
  const candidates = new Map<string, InlineImagePart[]>();
  // Prefer the last valid part when multiple MIME parts share a Content-ID.
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (!part.blob_id || !isInlineImageType(part.mime_type)) continue;
    const cid = normalizeContentId(part.cid);
    if (!cid) continue;
    const candidate = { ...part, blob_id: part.blob_id };
    const alternatives = candidates.get(cid);
    if (alternatives) alternatives.push(candidate);
    else candidates.set(cid, [candidate]);
  }
  return candidates;
}

watch([body, bodyColorScheme, selectedMessageId], ([next, colorScheme, messageId], _, onCleanup) => {
  renderToken.value += 1;
  teardownResizeObserver();
  iframeHeight.value = initialIframeHeight();
  iframeReady.value = false;
  resolvedCidPartIds.value = new Set();
  fillInlineImages = undefined;
  cidResolutionSettled.value = true;
  if (!next?.html) {
    iframeSrcDoc.value = '';
    return;
  }

  const safeHtml = sanitizeMessageDocument(next.html);
  const themedHtml = colorScheme === 'dark' ? adaptHtmlForDarkMode(safeHtml) : safeHtml;
  iframeSrcDoc.value = buildMessageSrcDoc(themedHtml, { colorScheme });

  const candidates = cidImageCandidates(attachmentParts.value);
  if (candidates.size === 0) return;

  const accountId = messageAccountId.value;
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());
  cidResolutionSettled.value = false;
  fillInlineImages = async (doc) => {
    const matches = new Map<InlineImagePart[], HTMLImageElement[]>();
    for (const image of doc.querySelectorAll<HTMLImageElement>(`img[${INLINE_CID_ATTRIBUTE}]`)) {
      const parts = candidates.get(image.getAttribute(INLINE_CID_ATTRIBUTE) ?? '');
      if (!parts) continue;
      const images = matches.get(parts);
      if (images) images.push(image);
      else matches.set(parts, [image]);
    }

    const current = () => !signal.aborted && selectedMessageId.value === messageId
      && iframeRef.value?.contentDocument === doc;
    const pending = matches.entries();
    const resolved = new Set<string>();
    const fill = async () => {
      for (const [parts, images] of pending) {
        for (const part of parts) {
          if (!current()) return;
          const url = await mailStore.loadInlineImageUrl(
            part.blob_id, part.mime_type, part.name, accountId, signal,
          );
          if (!current()) return;
          if (!url) continue;
          for (const image of images) image.src = url;
          resolved.add(part.part_id);
          break;
        }
      }
    };

    await Promise.all([fill(), fill()]);
    if (current()) {
      resolvedCidPartIds.value = resolved;
      cidResolutionSettled.value = true;
    }
  };
}, { immediate: true });

watch(() => mailStore.selectedMessageId, () => {
  forceLightBody.value = false;
});

let openingDraftId: number | null = null;
watch([message, body], ([selected, selectedBody]) => {
  if (!selected || Number(selected.is_draft) !== 1 || !selectedBody) return;
  if (openingDraftId === selected.id) return;
  openingDraftId = selected.id;
  void composeStore.prepareDraftFromMessage(selected, selectedBody).then((sessionId) => {
    if (sessionId && mailStore.selectedMessageId === selected.id) {
      mailStore.selectMessage(null);
      mailStore.clearSelection();
    }
  }).finally(() => {
    if (openingDraftId === selected.id) openingDraftId = null;
  });
}, { immediate: true });

// Only offered in dark mode for HTML bodies; plain text already follows the
// readable app theme.
const canForceLightBody = computed(() =>
  effectiveColorScheme.value === 'dark' && !!iframeSrcDoc.value);

function toggleBodyLightMode() {
  forceLightBody.value = !forceLightBody.value;
}

function getEffectiveColorScheme() {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (root.classList.contains('dark')) return 'dark';
    if (root.classList.contains('light')) return 'light';
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  // The app's CSS defaults to dark unless a light preference/theme wins.
  return 'dark';
}

function updateEffectiveColorScheme() {
  effectiveColorScheme.value = getEffectiveColorScheme();
}

function teardownResizeObserver() {
  initializedDocument = null;
  fitIframe = null;
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  iframeMeasurementCleanup?.();
  iframeMeasurementCleanup = null;
}

function teardownThemeObservers() {
  if (themeMediaQuery) {
    if (typeof themeMediaQuery.removeEventListener === 'function') {
      themeMediaQuery.removeEventListener('change', updateEffectiveColorScheme);
    } else if (typeof themeMediaQuery.removeListener === 'function') {
      themeMediaQuery.removeListener(updateEffectiveColorScheme);
    }
    themeMediaQuery = null;
  }

  if (themeMutationObserver) {
    themeMutationObserver.disconnect();
    themeMutationObserver = null;
  }
}

function initialIframeHeight() {
  return 120;
}

onMounted(() => {
  updateEffectiveColorScheme();

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    themeMediaQuery = window.matchMedia('(prefers-color-scheme: light)');
    if (typeof themeMediaQuery.addEventListener === 'function') {
      themeMediaQuery.addEventListener('change', updateEffectiveColorScheme);
    } else if (typeof themeMediaQuery.addListener === 'function') {
      themeMediaQuery.addListener(updateEffectiveColorScheme);
    }
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    themeMutationObserver = new MutationObserver(updateEffectiveColorScheme);
    themeMutationObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
});

onUnmounted(() => {
  teardownResizeObserver();
  teardownThemeObservers();
  iframeSrcDoc.value = '';
});

watch(iframeRef, (frame, _, onCleanup) => {
  if (!frame) return;
  let tick: number;
  const check = () => {
    if (!onIframeReady(frame)) tick = requestAnimationFrame(check);
  };
  tick = requestAnimationFrame(check);
  onCleanup(() => cancelAnimationFrame(tick));
}, { flush: 'post' });

function onIframeReady(iframe: HTMLIFrameElement | null, loaded = false): boolean {
  if (!iframe || iframe !== iframeRef.value) return true;
  const doc = iframe.contentDocument;
  if (!doc?.body || doc.URL !== 'about:srcdoc' || doc.readyState === 'loading') return false;
  if (doc === initializedDocument) {
    if (loaded) fitIframe?.();
    return true;
  }
  teardownResizeObserver();
  initializedDocument = doc;

  const onIframeKeyDown = (event: KeyboardEvent) => {
    onReadingKeyDown(event);
    invokeThunderbirdShortcut(event);
  };
  doc.addEventListener('keydown', onIframeKeyDown, true);

  let fitFrame: number | null = null;
  let fittedWidth = 0;
  const docEl = doc.documentElement;
  const bodyEl = doc.body;

  // Apply a fit ratio against the *current* iframe viewport. We
  // deliberately re-measure on every call (and never observe the
  // iframe document directly): caching a "natural" width from one
  // viewport size and re-using it at another viewport produced
  // unpredictable zoom values for responsive content, because text
  // and other reflowable elements report scrollWidth == viewport at
  // the moment of measurement rather than their true min-content
  // width.
  //
  // Clearing `zoom` before measuring ensures scrollWidth reflects the
  // content's preferred width at the current viewport, independent of
  // any prior fit we applied. The browser only commits one frame per
  // animation tick, so the transient zoom=1 reset is not visible.
  //
  // The approach is the CSS `zoom` model used by Gmail's mobile web
  // viewer, not `transform: scale` from the host — `zoom` participates
  // in layout, so the iframe document's scaled metrics stay consistent
  // and a ResizeObserver scoped to the host shell does not feed back
  // on its own writes.
  const applyFit = () => {
    if (fitFrame !== null) {
      cancelAnimationFrame(fitFrame);
      fitFrame = null;
    }
    const shellEl = htmlShellRef.value;
    const shellWidth = shellEl?.clientWidth ?? 0;
    fittedWidth = shellWidth;
    if (shellWidth <= 0) return;
    docEl.style.zoom = '';
    const contentWidth = Math.max(
      docEl.scrollWidth,
      bodyEl.scrollWidth,
      1,
    );
    const bodyStyle = doc.defaultView?.getComputedStyle(bodyEl);
    const rootStyle = doc.defaultView?.getComputedStyle(docEl);
    const bottomSpace = [
      bodyStyle?.marginBottom,
      rootStyle?.paddingBottom,
      rootStyle?.borderBottomWidth,
      rootStyle?.marginBottom,
    ].reduce((total, value) => total + Math.max(0, Number.parseFloat(value ?? '') || 0), 0);
    const bodyTop = Math.max(0, bodyEl.getBoundingClientRect().top + (doc.defaultView?.scrollY ?? 0));
    const contentHeight = Math.max(
      bodyTop + Math.max(bodyEl.offsetHeight, bodyEl.scrollHeight) + bottomSpace,
      initialIframeHeight(),
    );
    // Clamp the effective content width: even if the document reflowed
    // to fit a very narrow viewport, fall back to MIN_EMAIL_LAYOUT_WIDTH
    // so the email still renders at a sensible layout size and zooms
    // down rather than reflowing into something cramped.
    const effectiveWidth = Math.max(contentWidth, MIN_EMAIL_LAYOUT_WIDTH);
    const ratio = effectiveWidth > shellWidth ? shellWidth / effectiveWidth : 1;
    docEl.style.zoom = ratio === 1 ? '' : String(ratio);
    const nextHeight = Math.max(120, Math.ceil(contentHeight * ratio));
    if (nextHeight !== iframeHeight.value) {
      iframeHeight.value = nextHeight;
    }
    iframeReady.value = true;
  };
  fitIframe = applyFit;

  // MDN guidance for ResizeObserver feedback safety: defer the
  // callback to a rAF and skip re-entrant scheduling.
  const scheduleApplyFit = () => {
    if (fitFrame !== null) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      applyFit();
    });
  };

  doc.addEventListener('load', scheduleApplyFit, true);
  doc.addEventListener('error', scheduleApplyFit, true);
  doc.fonts?.addEventListener('loadingdone', scheduleApplyFit);
  doc.fonts?.addEventListener('loadingerror', scheduleApplyFit);
  iframeMeasurementCleanup = () => {
    if (fitFrame !== null) cancelAnimationFrame(fitFrame);
    doc.removeEventListener('keydown', onIframeKeyDown, true);
    doc.removeEventListener('load', scheduleApplyFit, true);
    doc.removeEventListener('error', scheduleApplyFit, true);
    doc.fonts?.removeEventListener('loadingdone', scheduleApplyFit);
    doc.fonts?.removeEventListener('loadingerror', scheduleApplyFit);
  };

  if (typeof ResizeObserver === 'function' && htmlShellRef.value) {
    resizeObserver = new ResizeObserver(() => {
      if (htmlShellRef.value?.clientWidth !== fittedWidth) scheduleApplyFit();
    });
    resizeObserver.observe(htmlShellRef.value);
  }
  applyFit();
  void fillInlineImages?.(doc);
  return true;
}

function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  return Number.isNaN(d.valueOf()) ? '' : d.toLocaleString();
}

// The stored body HTML references inline images by cid:, which only
// resolve within the original message. For reply/forward, inline those
// images as data: URLs in the quote so the compose send pipeline
// re-uploads them as fresh cid attachments on the new message; otherwise
// the quoted image is a dangling cid: reference.
async function quoteBody() {
  const b = body.value;
  if (!b?.html) return b ?? {};
  const candidates = cidImageCandidates(attachmentParts.value);
  if (candidates.size === 0) return b;
  const accountId = messageAccountId.value;
  const cidUrls = new Map<string, string>();
  for (const cid of referencedInlineImageContentIds(b.html)) {
    for (const part of candidates.get(cid) ?? []) {
      const url = await mailStore.loadInlineImageUrl(part.blob_id, part.mime_type, part.name, accountId);
      if (!url) continue;
      cidUrls.set(cid, url);
      break;
    }
  }
  if (cidUrls.size === 0) return b;
  return { ...b, html: sanitizeMessageHtml(b.html, cidUrls) };
}

async function reply() {
  if (!message.value) return;
  await composeStore.prepareReplyFromMessage(message.value, await quoteBody());
}

async function replyAll() {
  if (!message.value) return;
  await composeStore.prepareReplyAll(message.value, await quoteBody());
}

async function forward() {
  if (!message.value) return;
  composeStore.prepareForward(message.value, await quoteBody());
}

async function archive() {
  if (!message.value) return;
  try {
    await mailStore.archiveMessages([message.value.id], messageSource.value);
  } catch (err) {
    console.warn('[message-view] archive failed', err?.message ?? err);
  }
}

// Whitelisting only makes sense for messages currently in the Junk
// folder; the toolbar button is gated on this. Archiving from Archive
// is a no-op, so that button is gated the same way.
const isInJunkFolder = computed(() => mailStore.openMessageFolder?.role === 'junk');
const isInArchiveFolder = computed(() => mailStore.openMessageFolder?.role === 'archive');
const canWhitelistInJunk = computed(() => {
  const current = mailStore.openMessageFolder;
  return current?.role === 'junk'
    && mailStore.primaryFolders.some((folder) => folder.id === current.id);
});
const whitelisting = ref(false);

async function whitelistSender() {
  if (!message.value || whitelisting.value) return;
  whitelisting.value = true;
  try {
    await mailStore.whitelistSender(message.value.id, messageSource.value);
  } catch (err) {
    console.warn('[message-view] whitelist failed', err?.message ?? err);
  } finally {
    whitelisting.value = false;
  }
}

async function junk() {
  if (!message.value) return;
  try {
    await mailStore.junkMessages([message.value.id], messageSource.value);
  } catch (err) {
    console.warn('[message-view] junk failed', err?.message ?? err);
  }
}

// Send Later: a scheduled message renders through the normal detail
// view. While its submission is pending the toolbar is read-only and the
// banner owns Cancel Send; a settled row keeps the ordinary toolbar and
// only shows the banner while its filing handoff is in flight. Either
// way the Date row is labeled with the send time.
const scheduledStatus = computed(() => {
  const value = message.value?.scheduled_undo_status;
  return value === 'pending' || value === 'final' || value === 'canceled'
    ? value
    : null;
});
const hasScheduledBanner = computed(() => scheduledStatus.value != null);
const isPendingScheduled = computed(() => isScheduledMessage(message.value));
const cancelingScheduled = ref(false);

function describeTimeUntil(ms) {
  const target = Number(ms);
  if (!Number.isFinite(target)) return '';
  const diffMs = target - Date.now();
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const minutes = Math.round(diffMs / 60_000);
  if (Math.abs(minutes) < 60) return rtf.format(minutes, 'minute');
  const hours = Math.round(diffMs / 3_600_000);
  if (Math.abs(hours) < 48) return rtf.format(hours, 'hour');
  return rtf.format(Math.round(diffMs / 86_400_000), 'day');
}

const scheduledBannerText = computed(() => {
  const sendAt = message.value?.sent_at;
  switch (scheduledStatus.value) {
    case 'pending': {
      const relative = describeTimeUntil(sendAt);
      return relative
        ? t('messageView.scheduledToSendWithRelativeTime', { date: fmtDate(sendAt), relative })
        : t('messageView.scheduledToSend', { date: fmtDate(sendAt) });
    }
    case 'final':
      return t('messageView.thisMessageWasSentAndIsMovingToYour');
    case 'canceled':
      return t('messageView.sendingWasCanceledThisMessageIsMovingBackTo');
    default:
      return '';
  }
});

async function cancelScheduledSend() {
  if (!message.value || cancelingScheduled.value) return;
  cancelingScheduled.value = true;
  try {
    await mailStore.cancelScheduledSend(message.value.id);
  } catch (err) {
    console.warn('[message-view] cancel scheduled send failed', err?.message ?? err);
  } finally {
    cancelingScheduled.value = false;
  }
}

async function destroy() {
  if (!message.value) return;
  try {
    await mailStore.destroyMessage(message.value.id, messageSource.value);
  } catch (err) {
    // The store has already populated mailStore.error with a
    // human-readable string in describeMutationFailure. Suppress the
    // unhandled-rejection so Vue does not log "Unhandled error during
    // execution of native event handler"; we have already surfaced
    // the failure to the user via mailStore.error.
    console.warn('[message-view] delete failed', err?.message ?? err);
  }
}

function closeMessageView() {
  mailStore.selectMessage(null);
  mailStore.clearSelection();
}
</script>

<template>
  <section
    ref="messageViewEl"
    class="message-view"
    :style="{
      '--message-view-height': messageViewHeight > 0 ? `${messageViewHeight}px` : undefined,
      '--message-toolbar-height': `${toolbarHeight}px`,
      '--message-banner-height': `${scheduledBannerHeight}px`,
      '--message-attachment-bar-height': `${attachmentBarHeight}px`,
    }"
    :aria-label="t('messageView.messageDetail')"
    tabindex="-1"
    @keydown="onReadingKeyDown"
  >
    <div v-if="!message" class="message-view__empty">
      <p>{{ t('messageView.selectAMessageToReadIt') }}</p>
    </div>
    <article v-else class="message-view__article">
      <header ref="toolbarEl" class="message-view__header">
        <AppIconButton class="message-view__action message-view__action--back" @click="closeMessageView" :title="t('messageView.back')" :aria-label="t('messageView.back')">
          <ArrowLeft class="message-view__toolbar-icon" :size="18" :stroke-width="1.65" />
        </AppIconButton>
        <!-- Contextual: only in the Junk folder. Labeled and set apart at
             the leading edge so it reads as a folder-specific action,
             not one of the always-present icon buttons. -->
        <button
          v-if="canWhitelistInJunk"
          class="message-view__action message-view__action--whitelist"
          type="button"
          :disabled="whitelisting"
          @click="whitelistSender"
          :title="t('messageView.whitelistSenderAndMoveToInbox')"
          :aria-label="t('messageView.notJunkWhitelistSenderAndMoveToInbox')"
        >
          <span class="message-view__whitelist-label">{{ t('messageView.notJunk') }}</span>
        </button>
        <!-- A pending scheduled message is read-only: the toolbar keeps
             only Back and the view-mode toggle, and the banner below
             owns Cancel Send. -->
        <template v-if="!isPendingScheduled">
          <AppIconButton v-if="!isInArchiveFolder" class="message-view__action" @click="archive" :title="actionTitle(t('messageView.archive'), 'archive')" :aria-label="t('messageView.archive')">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--folder" aria-hidden="true" v-html="archiveIcon" />
          </AppIconButton>
          <AppIconButton v-if="!isInJunkFolder" class="message-view__action" @click="junk" :title="t('messageView.junk')" :aria-label="t('messageView.markAsJunk')">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--folder" aria-hidden="true" v-html="junkIcon" />
          </AppIconButton>
          <AppIconButton class="message-view__action" danger @click="destroy" :title="actionTitle(t('messageView.delete'), 'delete')" :aria-label="t('messageView.delete')">
            <Trash2 class="message-view__toolbar-icon" :size="18" :stroke-width="1.65" />
          </AppIconButton>
          <AppIconButton class="message-view__action" @click="reply" :title="actionTitle(t('messageView.reply'), 'reply')" :aria-label="t('messageView.reply')">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--shape" aria-hidden="true" v-html="replyIcon" />
          </AppIconButton>
          <AppIconButton class="message-view__action" @click="replyAll" :title="actionTitle(t('messageView.replyAll'), 'replyAll')" :aria-label="t('messageView.replyAll')">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--shape" aria-hidden="true" v-html="replyAllIcon" />
          </AppIconButton>
          <AppIconButton class="message-view__action" @click="forward" :title="actionTitle(t('messageView.forward'), 'forward')" :aria-label="t('messageView.forward')">
            <span class="message-view__toolbar-icon message-view__toolbar-icon--shape" aria-hidden="true" v-html="forwardIcon" />
          </AppIconButton>
          <!-- The message's tag stack (MK-6.5); opens the tag menu. -->
          <AppIconButton
            v-if="canTagMessage"
            ref="tagMenuButton"
            class="message-view__action message-view__action--tags"
            :title="actionTitle(tagStackLabel, 'openTagMenu')"
            :aria-label="tagStackLabel"
            aria-haspopup="dialog"
            :aria-expanded="tagMenuAnchor !== null"
            data-tag-picker-trigger
            @click="toggleTagMenu"
          >
            <MessageTagStack :tags="messageTags" />
          </AppIconButton>
        </template>
        <TagPickerPopover
          :anchor="tagMenuAnchor"
          :targets="messageTagTargets"
          :definitions="tagDefinitions"
          :trigger="tagMenuTrigger"
          :label="t('messageView.tags')"
          @close="closeTagMenu"
          @toggle="setMessageTag"
          @clear="clearMessageTags"
          @manage="manageTags"
        />
        <div class="message-view__view-actions">
        <AppIconButton
          v-if="effectiveColorScheme === 'dark'"
          class="message-view__action message-view__action--view-mode"
          :disabled="!canForceLightBody"
          :aria-pressed="forceLightBody"
          :title="forceLightBody ? t('messageView.viewThisMessageInDarkMode') : t('messageView.viewThisMessageInLightMode')"
          :aria-label="forceLightBody ? t('messageView.viewThisMessageInDarkMode') : t('messageView.viewThisMessageInLightMode')"
          @click="toggleBodyLightMode"
        >
          <Moon v-if="forceLightBody" :size="16" :stroke-width="1.75" />
          <Sun v-else :size="16" :stroke-width="1.75" />
        </AppIconButton>
        <MaximizeButton
          class="message-view__action message-view__action--maximize"
          :maximized="maximized"
          surface="messageView"
          @toggle="toggleMaximized"
        />
        </div>
      </header>
      <div v-if="hasScheduledBanner" ref="scheduledBannerEl" class="message-view__scheduled" role="status">
        <Clock :size="16" :stroke-width="1.75" aria-hidden="true" />
        <span class="message-view__scheduled-text">{{ scheduledBannerText }}</span>
        <button
          v-if="isPendingScheduled"
          class="message-view__scheduled-cancel"
          type="button"
          :disabled="cancelingScheduled"
          @click="cancelScheduledSend"
        >
          {{ cancelingScheduled ? t('messageView.canceling') : t('messageView.cancelSend') }}
        </button>
      </div>
      <section class="message-view__details" :class="{ 'message-view__details--expanded': headerExpanded }" :aria-label="t('messageView.messageHeader')">
        <AppIconButton
          v-show="compactHeader"
          class="message-view__details-toggle"
          :aria-expanded="headerExpanded"
          :aria-controls="metadataId"
          :aria-label="headerDetailsLabel"
          :title="headerDetailsLabel"
          @click="toggleHeaderDetails"
        >
          <ChevronDown :size="18" :stroke-width="1.75" aria-hidden="true" />
        </AppIconButton>
        <dl
          :id="metadataId"
          ref="metadataEl"
          class="message-view__metadata"
          :tabindex="compactHeader ? 0 : undefined"
          :aria-label="compactHeader ? t('messageView.messageDetails') : undefined"
        >
          <div class="message-view__metadata-row">
            <dt>{{ t('messageView.from') }}</dt>
            <dd>{{ senderText }}</dd>
          </div>
          <div v-if="message.to_text" v-show="metadataExpanded" class="message-view__metadata-row">
            <dt>{{ t('messageView.to') }}</dt>
            <dd>{{ message.to_text }}</dd>
          </div>
          <div v-if="ccText" v-show="metadataExpanded" class="message-view__metadata-row">
            <dt>{{ t('messageView.cc') }}</dt>
            <dd>{{ ccText }}</dd>
          </div>
          <div v-if="bccText" v-show="metadataExpanded" class="message-view__metadata-row">
            <dt>{{ t('messageView.bcc') }}</dt>
            <dd>{{ bccText }}</dd>
          </div>
          <div class="message-view__metadata-row message-view__title">
            <dt>{{ t('messageView.subject') }}</dt>
            <dd><h2>{{ message.subject || t('messageView.noSubject') }}</h2></dd>
          </div>
          <div v-show="metadataExpanded" class="message-view__metadata-row">
            <dt>{{ hasScheduledBanner ? t('messageView.sendAt') : t('messageView.date') }}</dt>
            <dd class="message-view__date">
              {{ fmtDate(hasScheduledBanner ? (message.sent_at ?? message.received_at) : message.received_at) }}
            </dd>
          </div>
          <div
            v-if="messageTags.length > 0"
            v-show="metadataExpanded"
            class="message-view__metadata-row message-view__tags-row"
          >
            <dt>{{ t('messageView.tags') }}</dt>
            <dd class="message-view__tags" data-message-tags>
              <MessageTagChip
                v-for="tag in messageTags"
                :key="tag.keyword"
                :tag="tag"
                :removable="canTagMessage"
                @remove="setMessageTag(tag.keyword, false)"
              />
            </dd>
          </div>
        </dl>
      </section>
      <div ref="bodyScrollEl" class="message-view__body" tabindex="0" :aria-label="t('messageView.messageBody')">
        <div
          v-if="iframeSrcDoc"
          ref="htmlShellRef"
          class="message-view__html-shell"
        >
          <iframe
            :key="renderToken"
            ref="iframeRef"
            class="message-view__html-frame"
            :srcdoc="iframeSrcDoc"
            :sandbox="IFRAME_SANDBOX"
            :inert="!iframeReady"
            :style="{
              height: `${iframeHeight}px`,
              backgroundColor: iframeBackground,
              opacity: iframeReady ? undefined : 0,
            }"
            :title="t('messageView.messageBody')"
            @load="onIframeReady($event.currentTarget as HTMLIFrameElement, true)"
          />
        </div>
        <div v-else-if="textHtml" class="message-view__text" v-html="textHtml" />
        <p v-else-if="!bodyLoaded" class="message-view__placeholder">{{ t('messageView.loadingMessage') }}</p>
        <MessageAttachmentPreviews
          :rows="attachmentRows"
          @preview="previewAttachment"
        />
      </div>
      <MessageAttachmentBar
        :context-key="selectedMessageId"
        :rows="attachmentRows"
        :class="{ 'message-view__attachment-bar--sizing': iframeSrcDoc && !iframeReady }"
        @preview="previewAttachment"
        @download="downloadAttachment"
        @retry="retryAttachment"
      />
    </article>
  </section>
</template>

<style scoped>
.message-view {
  /* The article (when a message is selected) or the empty placeholder
   * is the sole grid item here, and we want it to fill the column.
   * The header/body split lives one level down, on .message-view__article. */
  background: var(--panel);
  display: grid;
  grid-template-rows: 1fr;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.message-view__article {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  --message-content-inset: 20px;
  --message-content-trailing-inset: 16px;
  --message-html-edge-inset: 8px;
  --message-toolbar-edge-inset: 12px;
  --message-header-label-width: 56px;
}
.message-view__empty {
  display: grid;
  flex: 1 1 auto;
  min-height: 0;
  place-items: center;
  height: 100%;
  color: var(--muted);
}
.message-view__header {
  display: flex;
  flex-wrap: wrap;
  flex: 0 0 auto;
  gap: 6px;
  align-items: center;
  justify-content: flex-start;
  min-width: 0;
  min-height: 57px;
  padding: 11px var(--message-toolbar-edge-inset);
  overflow: hidden;
  border-bottom: 1px solid var(--border);
  container-type: inline-size;
}
/* At the pane's minimum width (240px) up to eight toolbar buttons must
   fit: they narrow and their negative margins take back the flex gap.
   (A container can only be queried from its descendants, hence the
   rule targets the buttons, not the header.) */
@container (max-width: 279px) {
  .message-view__header .message-view__action:where(:not(.message-view__action--whitelist)) {
    width: 28px;
    flex-basis: 28px;
    margin-left: -4px;
    margin-right: -4px;
  }
}
.message-view__details {
  flex: 0 0 auto;
  min-width: 0;
  padding: 12px var(--message-content-trailing-inset) 12px var(--message-content-inset);
  border-bottom: 1px solid var(--border-soft);
  background: color-mix(in srgb, var(--panel) 92%, var(--panel2));
}
.message-view__details-toggle {
  position: absolute;
  top: 4px;
  right: var(--message-content-trailing-inset);
}
.message-view__details-toggle[aria-expanded="true"] :deep(svg) {
  transform: rotate(180deg);
}
/* Send Later status strip, rendered above the normal metadata header. */
.message-view__scheduled {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 10px var(--message-content-trailing-inset) 10px var(--message-content-inset);
  border-bottom: 1px solid var(--border-soft);
  background: color-mix(in srgb, var(--accent) 12%, var(--panel));
  color: var(--text);
  font-size: 13px;
}
.message-view__scheduled-text {
  min-width: 0;
  flex: 1 1 auto;
}
.message-view__scheduled-cancel {
  flex: 0 0 auto;
  padding: 5px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border));
  border-radius: 6px;
  background: var(--panel);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s ease;
}
.message-view__scheduled-cancel:hover {
  background: var(--rowHover);
}
.message-view__scheduled-cancel:disabled {
  opacity: 0.5;
  cursor: default;
}
.message-view__metadata {
  display: grid;
  grid-template-columns: var(--message-header-label-width) minmax(0, 1fr);
  min-width: 0;
  column-gap: 12px;
  row-gap: 7px;
  margin: 0;
  font-size: 13px;
}
.message-view__metadata-row {
  display: contents;
}
.message-view__metadata dt {
  color: var(--muted);
  font-weight: 600;
  text-align: left;
}
.message-view__metadata dd {
  min-width: 0;
  margin: 0;
  color: var(--text);
  overflow-wrap: anywhere;
  white-space: normal;
}
.message-view__title h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
  white-space: normal;
}
.message-view__date { font-variant-numeric: tabular-nums; }
.message-view__tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}
/* Sized to its stack (three icons and "+N" run past 34px). */
.message-view__header .message-view__action--tags {
  width: auto;
  min-width: 34px;
  flex: 0 0 auto;
  padding: 0 6px;
}
/* Whitelist ("Not junk") is a contextual, Junk-only action. It leads
   the action group at the toolbar's leading edge, set apart from the
   always-present icon buttons by a trailing margin. Styled as a filled
   accent button matching the New Message button so it reads as the
   primary action for a junk message. */
.message-view__action--whitelist {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: auto;
  height: 34px;
  flex: 0 0 auto;
  padding: 0 12px;
  margin-inline-end: 10px;
  background: var(--accent);
  color: #fff;
  border: 1px solid color-mix(in srgb, var(--accent) 80%, #000);
  border-radius: 6px;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  white-space: nowrap;
  box-shadow: 0 1px 2px color-mix(in srgb, #000 16%, transparent);
  transition: filter 0.12s ease, box-shadow 0.12s ease;
}
.message-view__action--whitelist:hover {
  background: var(--accent);
  color: #fff;
  filter: brightness(1.04);
  box-shadow: 0 2px 5px color-mix(in srgb, #000 18%, transparent);
}
.message-view__action--whitelist:disabled,
.message-view__action--whitelist:disabled:hover {
  opacity: 0.5;
  filter: none;
  background: var(--accent);
  color: #fff;
}
.message-view__action--back { margin-right: 12px; }
/* View option, not a mail action — sits at the trailing edge. */
.message-view__view-actions {
  display: flex;
  gap: 6px;
  margin-left: auto;
}
.message-view__action--view-mode:disabled {
  visibility: hidden;
}
.message-view__action--view-mode[aria-pressed="true"] {
  background: var(--control-hover-bg);
  color: var(--text);
  box-shadow: inset 0 0 0 1px var(--control-hover-border);
}
.message-view__toolbar-icon {
  width: 18px;
  height: 18px;
  display: block;
  fill: none;
  stroke: currentColor;
  shape-rendering: geometricPrecision;
}
.message-view__toolbar-icon--shape {
  width: 20px;
  height: 20px;
  fill: currentColor;
  stroke: none;
}
.message-view__toolbar-icon--shape :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.message-view__toolbar-icon--shape :deep([fill="context-fill"]) {
  fill: transparent;
}
.message-view__toolbar-icon--shape :deep([fill="context-stroke"]) {
  fill: currentColor;
}
.message-view__toolbar-icon--folder {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: none;
}
.message-view__toolbar-icon--folder :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.message-view__toolbar-icon--folder :deep([fill="context-fill"]) {
  fill: color-mix(in srgb, currentColor 20%, transparent);
}
.message-view__toolbar-icon--folder :deep([fill="context-stroke"]) {
  fill: currentColor;
}

.message-view__attachment-bar--sizing:not(:focus-within) {
  visibility: hidden;
}

.message-view__body {
  /* The iframe is the sole rendering path for HTML message bodies.
   * It carries its own document, so alignment is applied to the frame
   * itself instead of rewriting the email's internal layout. The iframe
   * document owns the canvas color so simple HTML can follow the app
   * theme while styled emails keep their own design. */
  padding: 18px 0 0;
  flex: 0 1 auto;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  min-width: 0;
  min-height: 0;
}
.message-view__html-shell {
  margin-left: var(--message-html-edge-inset);
  margin-right: var(--message-html-edge-inset);
}
.message-view__html-frame {
  display: block;
  width: 100%;
  border: 0;
  /* Height is driven imperatively from onIframeLoad once the document
   * has laid out; min-height is the floor for the first paint when
   * the body viewport is not measurable yet. Fit-to-width for emails
   * with fixed widths is handled by CSS `zoom` on the iframe document
   * (set from onIframeLoad), not by an outer transform — that keeps the
   * iframe's outer box and content in the same coordinate space so a
   * ResizeObserver on the host shell cannot feedback-loop with itself. */
  min-height: 120px;
  background: var(--panel);
}
.message-view__text {
  margin: 0;
  padding: 0 22px 18px var(--message-content-inset);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  line-height: 1.55;
  /* Preserve the message's own line breaks and spacing (issue #25)
   * while still wrapping long lines and unbreakable tokens (URLs) so
   * the reading pane never needs horizontal scrolling. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text);
}
.message-view__text :deep(a) {
  color: var(--accent);
}
/* Quoted text, styled like Thunderbird Desktop: the `>` markers are
 * stripped and each nesting level gets a coloured left bar from the
 * Tango palette (comm-central messageQuotes.css), cycling every five
 * levels. The quoted text itself is not recoloured. */
.message-view__text :deep(blockquote.pt-quote) {
  margin: 1ex 0;
  padding: 0.4ex 1ex;
  border-inline-start: 2px solid rgb(114, 159, 207); /* Sky Blue 1 */
}
.message-view__text :deep(blockquote.pt-quote--l2) {
  border-inline-start-color: rgb(173, 127, 168); /* Plum 1 */
}
.message-view__text :deep(blockquote.pt-quote--l3) {
  border-inline-start-color: rgb(138, 226, 52); /* Chameleon 1 */
}
.message-view__text :deep(blockquote.pt-quote--l4) {
  border-inline-start-color: rgb(252, 175, 62); /* Orange 1 */
}
.message-view__text :deep(blockquote.pt-quote--l5) {
  border-inline-start-color: rgb(233, 185, 110); /* Chocolate 1 */
}
.message-view__placeholder { margin: 0; padding: 0 22px 18px; color: var(--muted); }

@media (max-width: 639px) {
  .message-view__article {
    --message-content-inset: 5px;
    --message-content-trailing-inset: 5px;
    --message-html-edge-inset: 5px;
    --message-toolbar-edge-inset: 5px;
    --message-body-min-height: min(48px, calc(var(--message-view-height, var(--app-viewport-height, 100vh)) * 0.15));
  }
  .message-view__details {
    --message-details-height: calc(
      var(--message-view-height, var(--app-viewport-height, 100vh))
      - var(--message-toolbar-height, 0px) - var(--message-banner-height, 0px)
      - var(--message-attachment-bar-height, 0px) - var(--message-body-min-height)
    );
    position: relative;
    display: flex;
    flex: 0 0 auto;
    min-height: 42px;
    max-height: max(42px, var(--message-details-height));
    padding-block: 6px;
    padding-right: calc(var(--message-content-trailing-inset) + 38px);
  }
  .message-view__details--expanded {
    max-height: max(42px, min(
      calc(var(--message-view-height, var(--app-viewport-height, 100vh)) * 0.25),
      var(--message-details-height)
    ));
  }
  .message-view__metadata {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
  }
  .message-view__metadata:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .message-view__body {
    min-height: var(--message-body-min-height);
  }
}
</style>
