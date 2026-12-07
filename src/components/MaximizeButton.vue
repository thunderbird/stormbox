<script setup lang="ts">
import { t } from '../i18n/messages';
import { computed } from 'vue';
import { Expand, Shrink } from '@lucide/vue';
import AppIconButton from './AppIconButton.vue';

const props = defineProps<{
  maximized: boolean;
  surface: 'composer' | 'messageView';
}>();

defineEmits<{
  toggle: [];
}>();
const label = computed(() => {
  if (!props.maximized) return t('maximizeButton.maximize');
  return props.surface === 'composer'
    ? t('maximizeButton.restoreComposer')
    : t('maximizeButton.restoreMessageView');
});
</script>

<template>
  <AppIconButton
    :aria-label="label"
    :title="label"
    @mousedown.prevent
    @click="$emit('toggle')"
  >
    <Shrink v-if="maximized" :size="18" :stroke-width="1.65" aria-hidden="true" />
    <Expand v-else :size="18" :stroke-width="1.65" aria-hidden="true" />
  </AppIconButton>
</template>
