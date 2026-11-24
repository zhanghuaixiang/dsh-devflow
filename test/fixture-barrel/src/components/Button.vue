<script setup>
defineProps({ label: { type: String, default: '' } })
</script>

<template>
  <button class="btn">{{ label }}</button>
</template>
