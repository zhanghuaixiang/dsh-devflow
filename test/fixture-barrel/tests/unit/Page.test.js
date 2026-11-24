import { mount } from '@vue/test-utils'
import Page from '@/pages/Page.vue'

test('renders page', () => {
  const wrapper = mount(Page)
  expect(wrapper.text()).toContain('x')
})
