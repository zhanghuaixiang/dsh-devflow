/**
 * dsh-ics-devflow client entry — right-sidebar tab (agent-teams pattern).
 *
 * Mount chain (verified against dsh-client-ui-sidebar-right rc.5 source):
 *   1. ctx.inject(['sidebarRight', 'sidebarRightTabs']) → host services.
 *      `sidebarRightTabs` (SidebarRightTabRegistry) accepts `.register({
 *      id, kind, title, guide? })` tab-type definitions; each definition's
 *      `guide` array is flattened into the start-panel entry cards and a
 *      card click auto-opens `openTab(kind)` — no manual open wiring needed.
 *   2. `native.slots.inject('sidebar.right.pane.tab', ...)` with
 *      `key: <definition id>` mounts the tab body (TabSlot resolves the
 *      slot entry by `entryKey: definition.id ?? tab.kind`).
 *   3. The `shell.overlay` floater stays as a secondary collapsed badge
 *      (self-positioned, top-right, like agent-teams' badge).
 *
 * Host contract: `dsh.client.inject` in package.json names the client
 * bundles (sidebar-right included) that must load before this plugin
 * applies; `exports.inject` names the cordis services `apply` reads.
 */

/** cordis services `apply` requires (service names, not packages). */
export const inject = ['slots', 'sessions', 'locale', 'uiSession']

const OVERLAY_SLOT = 'shell.overlay'
const BADGE_ID = 'devflow-badge'
const TAB_KIND = 'devflow-panel'
const TAB_ID = 'dsh-ics-devflow/panel'

/** Slot key declared by dsh-client-ui-layout; overlay entries render above the shell. */
const OVERLAY = { slot: OVERLAY_SLOT, id: BADGE_ID }

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx client context.
 */
export function apply(ctx) {
  // uiSession (UiSession service, rc.5): `.current` is a binding source —
  // `{ value, getSnapshot, subscribe }` whose value is `{ key: sessionId |
  // undefined, ... }`. Declaring `uiSession` in `inject` makes cordis start
  // the service before this plugin applies; the source itself is re-read at
  // slot-mount time (sessionProps) instead of being captured here, so a
  // late-starting service is still picked up on the next mount.
  const readSessionSource = () => {
    try {
      return ctx.uiSession?.current ?? undefined
    } catch {
      return undefined
    }
  }
  readSessionSource() // fail-soft probe: never throws even pre-service

  const sessionProps = () => ({ sessionSource: readSessionSource() })

  // --- Primary surface: right-sidebar tab (the agent-teams pattern). ---
  try {
    ctx.inject?.(['sidebarRight', 'sidebarRightTabs'], (native) => {
      // Tab type: gives the tab its title, and a `guide` entry makes the
      // start panel (compass page) render an entry card that opens this
      // tab on click (registry flattens definition.guide into cards).
      native.effect(() => native.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        title: () => 'DevFlow 面板',
        guide: [{
          id: 'devflow-panel',
          title: () => 'DevFlow 面板',
          description: () => '查看进行中的 DevFlow 需求与阶段进度',
          icon: ({ size = 26 } = {}) => compassGlyph(size),
        }],
      }))
      // Tab body content, keyed by the definition id so TabSlot's
      // entryKey lookup (`definition.id ?? tab.kind`) resolves to it.
      native.slots.inject('sidebar.right.pane.tab', () => {
        return ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          label: 'DevFlow 面板',
          inject: sessionProps,
        }, SidebarDevflowPanel)
      })
    })
  } catch {
    // sidebar-right unavailable (older host): the overlay badge below
    // still provides the read-only monitor.
  }

  // --- Secondary surface: self-positioned collapsed badge on the shell
  // overlay (same slot agent-teams uses for its floater). `shell.overlay`
  // is an inset:0 layer with no built-in placement, so the badge carries
  // its own fixed top-right coordinates.
  ctx.slots.inject(OVERLAY.slot, () => ctx.slots.register({
    name: OVERLAY.slot,
    id: OVERLAY.id,
    order: 81,
    label: 'DevFlow',
    inject: sessionProps,
  }, OverlayDevflowBadge))
}

/** Minimal compass glyph matching the start-panel hero icon style. */
function compassGlyph(size = 26) {
  const { createElement } = require('react')
  return createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    'aria-hidden': true,
  }, createElement('circle', { cx: 12, cy: 12, r: 9 }),
     createElement('path', { d: 'M15.5 8.5 13.4 13.4 8.5 15.5l2.1-4.9z', fill: 'currentColor', stroke: 'none' }))
}

/**
 * Sidebar tab body. Session-scoped slot entry: the session source arrives
 * via the register spec; the panel subscribes so switching sessions
 * re-filters the polled state (`?session=` server-side, Part 1 contract).
 */
function SidebarDevflowPanel({ sessionSource }) {
  const { DevflowPanel } = require('./panel.jsx')
  return SessionBound({ sessionSource, Component: DevflowPanel })
}

/**
 * Overlay badge: shows active-team count; click toggles a fixed panel.
 */
function OverlayDevflowBadge({ sessionSource }) {
  const { DevflowBadge } = require('./panel.jsx')
  return SessionBound({ sessionSource, Component: DevflowBadge })
}

/**
 * Shared session-source subscription wrapper (string snapshot, store-safe).
 *
 * `uiSession.current` (rc.5) is a BindingSource: `{ value, getSnapshot,
 * subscribe }` where `getSnapshot()` returns `.value` (the binding object,
 * `{ key: sessionId | undefined, ... }`). Both shapes are honoured below;
 * `subscribe` fires on every value swap, so useSyncExternalStore re-reads
 * through the fresh `sessionSource` prop on each notification.
 */
function SessionBound({ sessionSource, Component }) {
  const { createElement, useMemo, useSyncExternalStore } = require('react')

  // Stable wrappers (return a string) — safe for useSyncExternalStore even
  // when the underlying snapshot object identity churns.
  const subscribe = useMemo(() => (
    sessionSource?.subscribe
      ? (onChange) => sessionSource.subscribe(onChange)
      : () => () => {}
  ), [sessionSource])
  const getSnapshot = useMemo(() => () => {
    try {
      // BindingSource shape (rc.5): value lives on `.value`; a legacy
      // getSnapshot()-returning source is still honoured when present.
      const value = sessionSource?.value ?? sessionSource?.getSnapshot?.()
      return value?.key
    } catch {
      return undefined
    }
  }, [sessionSource])
  const sessionId = useSyncExternalStore(subscribe, getSnapshot)

  return createElement(Component, { sessionId })
}
