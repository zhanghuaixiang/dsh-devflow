<script setup>
import Card from '@/components/Card.vue'

function onSelect() {}
</script>

<template>
  <div class="home">
    <h2>{{ $t('home.title') }}</h2>
    <Card title="hello" @select="onSelect" />
  </div>
</template>
