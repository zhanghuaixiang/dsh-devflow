import { mount } from '@vue/test-utils'
import Button from '@/components/Button.vue'

test('renders slot content', () => {
  const wrapper = mount(Button, { slots: { default: 'go' } })
  expect(wrapper.text()).toContain('go')
})
