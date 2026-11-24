<script setup>
import Button from './Button.vue'

defineProps({
  title: { type: String, required: true },
})
defineEmits(['select'])
</script>

<template>
  <section class="card">
    <h2 class="card__title">{{ title }}</h2>
    <Button type="primary" @click="$emit('select')">go</Button>
  </section>
</template>

<style lang="scss" scoped>
@use '@/styles/vars' as *;

.card {
  border-radius: $radius;
  background: $surface;
}
</style>
