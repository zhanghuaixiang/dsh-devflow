<script setup>
defineProps({
  type: { type: String, default: 'primary' },
  disabled: { type: Boolean, default: false },
})
defineEmits(['click'])
</script>

<template>
  <button class="btn" :class="`btn--${type}`" :disabled="disabled" @click="$emit('click')">
    <slot />
  </button>
</template>

<style lang="scss" scoped>
@use '@/styles/vars' as *;

.btn {
  border-radius: $radius;
  color: $brand;
}
</style>
