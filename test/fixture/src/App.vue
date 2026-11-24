<script setup>
import Home from './pages/Home.vue'
import Card from './components/Card.vue'
</script>

<template>
  <main class="app">
    <h1 class="app__title">{{ $t('app.title') }}</h1>
    <Home />
    <Card title="demo" />
  </main>
</template>
