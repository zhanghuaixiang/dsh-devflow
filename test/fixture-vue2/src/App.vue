<template>
  <div id="app">
    <List :items="items" @select="onSelect" />
  </div>
</template>

<script>
import List from '@/components/List.vue'

export default {
  components: { List },
  data() {
    return { items: [] }
  },
  methods: {
    onSelect(item) {
      this.$store.dispatch('user/login', item)
      this.$router.push('/home')
    },
  },
}
</script>
