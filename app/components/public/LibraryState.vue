<script setup lang="ts">
defineProps<{
  variant: 'error' | 'loading' | 'unavailable'
  title: string
  description?: string
  heading?: 'h1' | 'h2' | 'h3'
}>()
</script>

<template>
  <div class="library-state" :class="`library-state--${variant}`">
    <div class="library-state-copy">
      <div :role="variant === 'error' ? 'alert' : variant === 'loading' ? 'status' : undefined">
        <component :is="heading ?? 'h2'" class="library-state-heading">{{ title }}</component>
        <p v-if="description" class="library-state-description">{{ description }}</p>
      </div>
      <div v-if="$slots.default" class="library-state-actions">
        <slot />
      </div>
    </div>
  </div>
</template>

<style scoped>
.library-state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 2rem;
  min-block-size: 13rem;
  padding: clamp(2.25rem, 5vw, 4.5rem) 0;
}
.library-state-copy { max-inline-size: 38rem; min-inline-size: 0; }
.library-state-heading { margin: 0; overflow-wrap: anywhere; font-family: var(--font-display); font-size: clamp(1.3rem, 2.4vw, 1.7rem); font-weight: 500; line-height: 1.45; }
.library-state-description { max-inline-size: 38rem; margin: .65rem 0 0; overflow-wrap: anywhere; color: var(--text-muted); font-size: .94rem; line-height: 1.8; text-wrap: pretty; }
.library-state-actions { display: flex; flex-wrap: wrap; gap: .6rem; margin-block-start: 1.5rem; }
.library-state--error .library-state-heading { color: var(--danger); }

</style>
