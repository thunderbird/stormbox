<script setup lang="ts">
import { t } from '../i18n/messages';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Check, X } from '@lucide/vue';

import { useModalFocus } from '../composables/useModalFocus';
import { useAuthStore } from '../stores/auth-store';
import { useMailStore } from '../stores/mail-store';
import { closeContainingDropdown } from '../utils/dropdown';
import { folderCapabilities } from '../utils/folder-capabilities';
import { isComposingKeyEvent } from '../utils/keyboard';
import { flattenFolderTree, folderDisplayName } from '../utils/folder-presentation';
import AppDropdown from './AppDropdown.vue';

const props = withDefaults(
  defineProps<{
    /** Preselected parent folder; null = top level. */
    initialParentId?: number | null;
  }>(),
  { initialParentId: null },
);
const emit = defineEmits<{ close: [] }>();

const authStore = useAuthStore();
const mailStore = useMailStore();
const dialogEl = ref<HTMLElement | null>(null);
const nameEl = ref<HTMLInputElement | null>(null);
useModalFocus(dialogEl, {
  containTab: true,
  initialFocus: nameEl,
  onDefault: submit,
});
const name = ref('');
const parentFolderId = ref<number | null>(props.initialParentId);
const failure = ref<string | null>(null);

interface ParentOption {
  id: number | null;
  label: string;
  group: string;
}

/**
 * Eligible parents: "Top Level" plus every folder of the signed-in
 * account, and shared folders whose owner granted mayCreateChild
 * (RFC 9670; Stalwart rejects top-level creates on shared accounts,
 * so shared accounts get no root option).
 */
const parentOptions = computed<ParentOption[]>(() => {
  const options: ParentOption[] = [];
  for (const account of mailStore.accounts) {
    const isOwn = account.id === authStore.accountId;
    const group = isOwn
      ? account.display_name ?? account.primary_email ?? t('folderCreateDialog.myAccount')
      : t('folderCreateDialog.shared', { value1: account.display_name ?? account.primary_email ?? t('folderCreateDialog.sharedAccount') });
    const rows = flattenFolderTree(
      mailStore.folders.filter((f) => f.account_id === account.id),
    ).filter((entry) =>
      folderCapabilities(entry.folder, authStore.accountId).mayCreateChild);
    if (isOwn) {
      options.push({ id: null, get label() { return t('folderCreateDialog.topLevel'); }, group });
    }
    for (const entry of rows) {
      options.push({
        id: entry.folder.id,
        label: `${'\u00a0'.repeat(entry.depth * 3)}${folderDisplayName(entry.folder)}`,
        group,
      });
    }
  }
  return options;
});

const groups = computed(() => {
  const byGroup = new Map<string, ParentOption[]>();
  for (const option of parentOptions.value) {
    if (!byGroup.has(option.group)) byGroup.set(option.group, []);
    byGroup.get(option.group)!.push(option);
  }
  return [...byGroup.entries()].map(([label, options]) => ({ label, options }));
});

/** The closed control shows the choice without its tree indentation. */
const selectedParentLabel = computed(() => {
  const chosen = parentOptions.value.find((option) => option.id === parentFolderId.value);
  return (chosen?.label ?? t('folderCreateDialog.topLevel')).replace(/^\u00a0+/, '');
});

function pickParent(id: number | null, event: Event) {
  parentFolderId.value = id;
  closeContainingDropdown(event);
}

const canSubmit = computed(() => name.value.trim().length > 0 && !mailStore.folderCreatePending);

async function submit() {
  if (!canSubmit.value) return;
  failure.value = null;
  const result = await mailStore.createFolder({
    name: name.value,
    parentFolderId: parentFolderId.value,
  });
  if (result.ok) {
    emit('close');
    return;
  }
  switch (result.reason) {
    case 'duplicateName':
      failure.value = t('folderCreateDialog.aFolderWithThatNameAlreadyExistsHere');
      break;
    case 'forbidden':
      failure.value = t('folderCreateDialog.youDoNotHavePermissionToCreateAFolder');
      break;
    case 'overQuota':
      failure.value = t('folderCreateDialog.thisAccountHasReachedItsFolderLimitDeleteSome');
      break;
    case 'tooDeep':
      failure.value = t('folderCreateDialog.foldersCannotBeNestedThisDeeplyChooseAParent');
      break;
    default:
      failure.value = result.reason
        ? t('folderCreateDialog.couldNotCreateFolderWithReason', { reason: result.reason })
        : t('folderCreateDialog.couldNotCreateTheFolder');
  }
}

function onWindowKeydown(event: KeyboardEvent) {
  // Escape cancels an input-method conversion in the name field, so it
  // belongs to the composition rather than to this dialog.
  if (isComposingKeyEvent(event)) return;
  if (event.key === 'Escape') emit('close');
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown);
});
</script>

<template>
  <!-- Teleported for the same containing-block reason as the manager
       dialog: the sidebar's transform would trap this fixed overlay. -->
  <Teleport to="body">
  <div class="folder-create" role="presentation" @click.self="emit('close')">
    <section
      ref="dialogEl"
      class="folder-create__panel"
      role="dialog"
      aria-modal="true"
      aria-labelledby="folder-create-title"
      tabindex="-1"
    >
      <header class="folder-create__header">
        <h2 id="folder-create-title">{{ t('folderCreateDialog.newFolder') }}</h2>
        <button
          type="button"
          class="folder-create__close"
          :aria-label="t('folderCreateDialog.closeNewFolder')"
          @click="emit('close')"
        >
          <X :size="18" :stroke-width="2" aria-hidden="true" />
        </button>
      </header>
      <form class="folder-create__form" @submit.prevent="submit">
        <label class="folder-create__field">
          <span>{{ t('folderCreateDialog.name') }}</span>
          <input
            ref="nameEl"
            v-model="name"
            type="text"
            class="folder-create__input"
            :placeholder="t('folderCreateDialog.folderName')"
            data-folder-create-name
          />
        </label>
        <div class="folder-create__field">
          <span id="folder-create-parent-label">{{ t('folderCreateDialog.parent') }}</span>
          <AppDropdown class="folder-create__parent" data-folder-create-parent>
            <summary
              class="app-dropdown__summary folder-create__parent-summary"
              aria-labelledby="folder-create-parent-label"
            >{{ selectedParentLabel }}</summary>
            <div class="app-dropdown__menu folder-create__parent-menu" role="menu" :aria-label="t('folderCreateDialog.parentFolder')">
              <template v-for="group in groups" :key="group.label">
                <span class="app-dropdown__heading" aria-hidden="true">{{ group.label }}</span>
                <button
                  v-for="option in group.options"
                  :key="option.id ?? 'root'"
                  type="button"
                  class="app-dropdown__item"
                  role="menuitemradio"
                  :aria-checked="parentFolderId === option.id"
                  :data-folder-parent-option="option.id ?? 'root'"
                  @click="pickParent(option.id, $event)"
                >
                  <Check v-if="parentFolderId === option.id" :size="14" />
                  <span v-else aria-hidden="true" />
                  <span>{{ option.label }}</span>
                </button>
              </template>
            </div>
          </AppDropdown>
        </div>
        <p v-if="failure" class="folder-create__error">{{ failure }}</p>
        <div class="folder-create__actions">
          <button
            type="button"
            class="folder-create__btn"
            @click="emit('close')"
          >{{ t('folderCreateDialog.cancel') }}</button>
          <button
            type="submit"
            class="folder-create__btn folder-create__btn--primary"
            :disabled="!canSubmit"
            data-folder-create-submit
          >{{ mailStore.folderCreatePending ? t('folderCreateDialog.creating') : t('folderCreateDialog.create') }}</button>
        </div>
      </form>
    </section>
  </div>
  </Teleport>
</template>

<style scoped>
.folder-create {
  position: fixed;
  inset: 0;
  z-index: 130;
  display: grid;
  place-items: center;
  padding: 16px;
  background: var(--modal-scrim);
  backdrop-filter: var(--modal-scrim-blur);
}
.folder-create__panel {
  width: min(400px, 100%);
  border: 1px solid var(--modal-border);
  border-radius: 16px;
  background: var(--modal-surface);
  color: var(--text);
  box-shadow: var(--modal-shadow);
}
@media (max-width: 639px) {
  .folder-create {
    align-items: end;
    padding: 0;
  }
  .folder-create__panel {
    width: 100%;
    border-radius: 16px 16px 0 0;
    border-bottom: 0;
  }
}
.folder-create__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 18px 8px;
}
.folder-create__header h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}
.folder-create__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.folder-create__close:hover,
.folder-create__close:focus-visible {
  background: var(--rowHover);
  border-color: var(--border);
  color: var(--text);
  outline: none;
}
.folder-create__form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 6px 18px 16px;
}
.folder-create__field {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--muted);
}
.folder-create__field > span {
  flex-shrink: 0;
  width: 64px;
}
.folder-create__input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--control-border);
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
}
.folder-create__input:focus-visible {
  outline: none;
  border-color: var(--accent);
}
.folder-create__parent {
  flex: 1;
  min-width: 0;
}
/* The field look of .folder-create__input, on a summary. */
.folder-create__parent-summary {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--control-border);
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 13px;
}
.folder-create__parent-summary::after {
  margin-left: auto;
}
.folder-create__parent-menu {
  right: 0;
}
.folder-create__error {
  margin: 0;
  font-size: 12px;
  color: #d93025;
}
.folder-create__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.folder-create__btn {
  padding: 6px 14px;
  border: 1px solid var(--control-border);
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
.folder-create__btn:hover:not(:disabled) { background: var(--rowHover); }
.folder-create__btn:disabled { opacity: 0.55; cursor: default; }
.folder-create__btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.folder-create__btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 88%, #000);
}
</style>
