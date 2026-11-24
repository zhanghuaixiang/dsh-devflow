const state = { name: '' }

export default {
  namespaced: true,
  state,
  mutations: {
    LOGIN(state, name) {
      state.name = name
    },
  },
  actions: {
    login({ commit }, name) {
      commit('LOGIN', name)
    },
  },
  getters: {
    isLogin: state => Boolean(state.name),
  },
}
