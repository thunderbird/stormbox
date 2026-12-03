<script setup lang="ts">
import { t } from '../i18n/messages';
import { computed } from 'vue';
import { X } from '@lucide/vue';

import { COMPOSE_STATE } from '../constants/states';
import { useMailStore } from '../stores/mail-store';
import {
  COMPOSE_PRESENTATION,
  sessionLabel,
  useComposeStore,
} from '../stores/compose-store';
import { useContactsStore } from '../stores/contacts-store';

interface ToastAction {
  label: string;
  /** Accessible name; says which message the action is for when several toasts show. */
  name: string;
  run: () => void;
}

interface ToastDismiss {
  name: string;
  run: () => void;
}

interface ToastEntry {
  key: string;
  message: string;
  kind: 'error' | 'success' | 'progress';
  /** Set on the entries that stand in for a compose session while it is off screen (CS-1.16). */
  sessionId?: string;
  action?: ToastAction;
  /** Null for an entry that resolves on its own and offers no dismiss. */
  dismiss: ToastDismiss | null;
}

function plainDismiss(run: () => void): ToastDismiss {
  return { get name() { return t('storeErrorToast.dismiss'); }, run };
}

const mailStore = useMailStore();
const composeStore = useComposeStore();
const contactsStore = useContactsStore();

// Compose errors are already surfaced inline in the dialog while it
// is open; they only need a global toast when compose has closed
// without the user reading the inline message.
const entries = computed<ToastEntry[]>(() => {
  const out: ToastEntry[] = [];
  if (mailStore.error) {
    out.push({
      key: 'mail',
      message: mailStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { mailStore.error = null; }),
    });
  }
  if (mailStore.notice) {
    out.push({
      key: 'mail-notice',
      message: mailStore.notice,
      kind: 'success',
      dismiss: plainDismiss(() => { mailStore.notice = null; }),
    });
  }
  // One entry per session whose send has taken it off screen: progress
  // while the send is in flight, then — when the session had to dock
  // because another composer was expanded — the failure with Open. The
  // entry keeps its key across the two so the same toast changes state.
  for (const session of composeStore.sessions) {
    const label = sessionLabel(session);
    if (session.presentation === COMPOSE_PRESENTATION.HIDDEN
        && session.status === COMPOSE_STATE.SENDING) {
      out.push({
        key: `compose-send:${session.id}`,
        sessionId: session.id,
        kind: 'progress',
        message: session.sendingScheduledAt
          ? t('storeErrorToast.schedulingMessage', { subject: label })
          : t('storeErrorToast.sendingMessage', { subject: label }),
        dismiss: null,
      });
    } else if (session.dockedSendFailure) {
      out.push({
        key: `compose-send:${session.id}`,
        sessionId: session.id,
        kind: 'error',
        get message() { return t('storeErrorToast.couldnTSend', { value1: label }); },
        action: {
          get label() { return t('storeErrorToast.open'); },
          get name() { return t('storeErrorToast.open2', { value1: label }); },
          run: () => { composeStore.restore(session.id); },
        },
        dismiss: {
          get name() { return t('storeErrorToast.dismissTheSendFailureOf', { value1: label }); },
          run: () => { composeStore.dismissSendFailureNotice(session.id); },
        },
      });
    }
  }
  if (!composeStore.isOpen && composeStore.error) {
    out.push({
      key: 'compose',
      message: composeStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { composeStore.error = null; }),
    });
  }
  if (composeStore.notice) {
    out.push({
      key: 'compose-notice',
      message: composeStore.notice,
      kind: 'success',
      dismiss: plainDismiss(() => { composeStore.clearNotice(); }),
    });
  }
  if (contactsStore.error) {
    out.push({
      key: 'contacts',
      message: contactsStore.error,
      kind: 'error',
      dismiss: plainDismiss(() => { contactsStore.error = null; }),
    });
  }
  return out;
});
</script>

<template>
  <div
    v-if="entries.length > 0"
    class="store-error-toast"
    role="status"
    aria-live="polite"
    aria-atomic="true"
  >
    <div
      v-for="entry in entries"
      :key="entry.key"
      class="store-error-toast__item"
      :class="{
        'store-error-toast__item--success': entry.kind === 'success',
        'store-error-toast__item--progress': entry.kind === 'progress',
      }"
      :data-session-id="entry.sessionId"
      :aria-busy="entry.kind === 'progress' ? 'true' : undefined"
    >
      <span class="store-error-toast__message">{{ entry.message }}</span>
      <button
        v-if="entry.action"
        class="store-error-toast__action"
        type="button"
        :aria-label="entry.action.name"
        @click="entry.action.run()"
      >{{ entry.action.label }}</button>
      <button
        v-if="entry.dismiss"
        class="store-error-toast__dismiss"
        type="button"
        :aria-label="entry.dismiss.name"
        :title="t('storeErrorToast.dismiss')"
        @click="entry.dismiss.run()"
      >
        <X :size="14" :stroke-width="2" aria-hidden="true" />
      </button>
      <span
        v-if="entry.kind === 'progress'"
        class="store-error-toast__progress"
        aria-hidden="true"
      />
    </div>
  </div>
</template>

<style scoped>
.store-error-toast {
  position: fixed;
  z-index: 80;
  inset-inline: 0;
  bottom: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}

.store-error-toast__item {
  position: relative;
  overflow: hidden;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 12px;
  max-width: min(560px, calc(100vw - 32px));
  padding: 10px 12px 10px 14px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: var(--toast-bg, #c93838);
  color: #fff;
  box-shadow: 0 12px 28px color-mix(in srgb, #000 35%, transparent);
  font-size: 13px;
  line-height: 1.4;
  transition: background-color 0.2s ease, color 0.2s ease, border-color 0.2s ease;
}

.store-error-toast__item--success {
  background: var(--toast-success-bg, #2e9e63);
}

/* In flight: the app's own surface with the accent hairline sweeping along
   the top, so the outcome colour (success or error) is the change the eye
   catches when the send settles. */
.store-error-toast__item--progress {
  background: var(--panel, #fff);
  color: var(--text, #111827);
  border-color: var(--border, #d9d9de);
}

/* The message yields to the controls: an unbreakable subject wraps inside
   the toast instead of pushing Open and Dismiss out of it. */
.store-error-toast__message {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.store-error-toast__action {
  flex: 0 0 auto;
  padding: 2px 10px;
  border: 1px solid rgba(255, 255, 255, 0.55);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.12);
  color: inherit;
  font: inherit;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
}
.store-error-toast__action:hover,
.store-error-toast__action:focus-visible {
  background: rgba(255, 255, 255, 0.24);
  outline: none;
}

.store-error-toast__dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.store-error-toast__dismiss:hover,
.store-error-toast__dismiss:focus-visible {
  background: rgba(255, 255, 255, 0.15);
  outline: none;
}

.store-error-toast__progress {
  position: absolute;
  inset: 0 0 auto 0;
  height: 2px;
  background: color-mix(in srgb, var(--accent, #1373d9) 25%, transparent);
}
.store-error-toast__progress::after {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 38%;
  background: var(--accent, #1373d9);
  animation: store-error-toast-sweep 1.4s ease-in-out infinite;
}

@keyframes store-error-toast-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(270%); }
}

@media (prefers-reduced-motion: reduce) {
  .store-error-toast__item {
    transition: none;
  }
  .store-error-toast__progress::after {
    width: 100%;
    animation: none;
  }
}
</style>
