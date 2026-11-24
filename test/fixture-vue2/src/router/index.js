import Vue from 'vue'
import VueRouter from 'vue-router'

Vue.use(VueRouter)

const routes = [
  { path: '/home', name: 'home', component: () => import('@/components/List.vue') },
]

export default new VueRouter({ routes })
