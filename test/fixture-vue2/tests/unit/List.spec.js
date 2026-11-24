import { shallowMount } from '@vue/test-utils'
import List from '@/components/List.vue'

test('renders items', () => {
  const wrapper = shallowMount(List, { propsData: { items: ['a'] } })
  expect(wrapper.text()).toContain('a')
})
