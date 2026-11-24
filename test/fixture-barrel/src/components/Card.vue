<script setup>
import Button from './Button.vue'
defineProps({ title: { type: String, default: '' } })
</script>

<template>
  <section class="card">
    <h2>{{ title }}</h2>
    <Button label="go" />
  </section>
</template>
