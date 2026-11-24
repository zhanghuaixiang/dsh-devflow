<template>
  <ul class="list">
    <li v-for="item in items" :key="item" @click="pick(item)">{{ item }}</li>
  </ul>
</template>

<script>
export default {
  props: ['items'],
  methods: {
    pick(item) {
      this.$emit('select', item)
    },
  },
}
</script>

<style lang="scss" scoped>
@use '@/styles/vars' as *;

.list {
  color: $brand;
}
</style>
