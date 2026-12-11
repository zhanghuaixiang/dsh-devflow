/**
 * DevFlow visualization panel — read-only agent-teams formation view.
 *
 * Mirrors dsh-agent-teams' ActivityPanel composition (TeamSection +
 * DependencyMap + ProgressOverview), projected onto DevFlow's pipeline
 * reality: the root card is the team, each pipeline stage is a member
 * station, and the stage chain (analysis → develop → test → …) renders
 * as the reference panel's compact left-to-right DAG.
 *
 * Read-only: no actions, no `apply` affordances, no navigation — the
 * only interaction is the collapse toggles. All colors use host theme
 * variables; the host allocates the space (no fixed positioning).
 */
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { pollState } from './state-polling.js'

const PIPELINE_LABELS = {
  P0: 'P0 直做',
  P1: 'P1 只分析',
  P2: 'P2 改+验',
  P3: 'P3 标准',
  P4: 'P4 全量',
}

const SOURCE_HINTS = {
  'task-board': null,
  'local-file': '（本地账本）',
  unavailable: null,
}

/* ------------------------------------------------------------------ */
/* Shared palette helpers (agent-teams ACCENTS / taskTone).            */
/* ------------------------------------------------------------------ */

/** Stable per-member hue (agent-teams golden-angle spread). Reds are folded
    away — hue stays the member's identity color; red is reserved for failure.
    Blue region is lightened so blue members stay vivid on dark panels. */
function accentOf(id) {
  const raw = (stableHash(String(id)) * 137.508) % 360
  const hue = raw < 30 || raw > 335 ? (raw + 50) % 360 : raw
  const blue = hue >= 195 && hue <= 245
  return `hsl(${Math.round(hue)} ${blue ? '80%' : '62%'} ${blue ? '58%' : '45%'})`
}

function stableHash(value) {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) hash = (hash << 5) - hash + value.charCodeAt(index) | 0
  return Math.abs(hash)
}

/** Role avatar glyph: 主/需/代/审/测 per DevFlow role — four stations share
    the 代 prefix in their label, so name-initial would collide. */
const ROLE_GLYPHS = {
  captain: '主',
  'devflow-analyst': '需',
  'devflow-developer': '代',
  'devflow-reviewer': '审',
  'devflow-tester': '测',
}

function memberInitial(member) {
  const name = String(member?.name ?? '').trim()
  const role = String(member?.role ?? '')
  if (ROLE_GLYPHS[role]) return ROLE_GLYPHS[role]
  // Unknown preset: fall back to the role label's distinguishing glyph.
  if (name.includes('审核')) return '审'
  if (name.includes('测试')) return '测'
  if (name.includes('开发')) return '代'
  if (name.includes('分析')) return '需'
  return name.slice(0, 1).toUpperCase() || '?'
}

/** agent-teams taskTone: failed/cancelled keep their tone, else the visual state. */
function taskTone(state, status) {
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return state
}

const STATE_COLORS = {
  completed: 'var(--dsw-alias-state-success, #1a7f37)',
  running: 'var(--dsw-alias-state-business-primary, #1f6feb)',
  claimed: 'var(--dsw-alias-state-warning, #9e6a03)',
  blocked: 'var(--dsw-alias-state-error, #cf222e)',
  failed: 'var(--dsw-alias-state-error, #cf222e)',
  cancelled: 'var(--dsw-alias-label-tertiary, #8b8b94)',
  open: 'var(--dsw-alias-label-tertiary, #8b8b94)',
  pending: 'var(--dsw-alias-label-tertiary, #8b8b94)',
}

const STATE_LABELS = {
  completed: '已完成',
  running: '运行中',
  claimed: '已认领',
  blocked: '受阻',
  failed: '失败',
  cancelled: '已取消',
  open: '待开始',
  pending: '待开始',
  passed: '已完成',
  uncertain: '待确认',
  starting: '启动中',
}

const stateColor = state => STATE_COLORS[state] ?? STATE_COLORS.pending
const stateLabel = state => STATE_LABELS[state] ?? state

/* ------------------------------------------------------------------ */
/* CSS (single injected stylesheet, agent-teams module-css pattern).   */
/* ------------------------------------------------------------------ */

const CSS_TEXT = `
[data-plugin-devflow-panel] {
  font-size: 13px;
  color: var(--dsw-alias-label-primary, #1f2328);
  font-variant-numeric: tabular-nums;
  /* agent-teams TeamConsole root pattern: fill the tab pane and own the
     scroll — the host's tab body clips without providing a scrollbar. */
  height: 100%;
  max-height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
}
[data-plugin-devflow-panel] * { box-sizing: border-box; }

.dfp-team { border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent)); border-radius: 10px; margin-bottom: 10px; overflow: hidden; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 4%, transparent)); }
.dfp-team-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); }
.dfp-team-name { font-weight: 650; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.dfp-chip { flex: none; display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 11px; line-height: 18px; white-space: nowrap; }
.dfp-chip[data-tone="pipeline"] { color: var(--dsw-alias-state-business-primary, #1f6feb); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 12%, transparent); }
.dfp-chip[data-tone="neutral"] { color: var(--dsw-alias-label-secondary, #57606a); background: var(--dsw-alias-bg-layer-2, #eaeef2); }
.dfp-chip[data-tone="active"] { color: var(--dsw-alias-state-success, #1a7f37); background: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 12%, transparent); }
.dfp-chip[data-tone="done"] { color: var(--dsw-alias-label-secondary, #57606a); background: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 10%, transparent); }
.dfp-chip[data-tone="warning"] { color: var(--dsw-alias-state-error, #cf222e); background: color-mix(in srgb, var(--dsw-alias-state-error, #cf222e) 10%, transparent); }
.dfp-archive-btn { flex: none; display: inline-flex; align-items: center; justify-content: center; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #8b8b94); font: inherit; font-size: 12px; line-height: 18px; padding: 0 4px; border-radius: 4px; cursor: pointer; }
.dfp-archive-btn:hover { color: var(--dsw-alias-state-error, #cf222e); background: color-mix(in srgb, var(--dsw-alias-state-error, #cf222e) 10%, transparent); }

.dfp-progress { display: flex; align-items: center; gap: 6px; padding: 8px 12px 0; }
.dfp-segments { display: flex; gap: 3px; flex: 1; }
.dfp-segment { flex: 1; height: 4px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2, #eaeef2); }
.dfp-segment[data-state] { background: var(--seg, var(--dsw-alias-bg-layer-2, #eaeef2)); }
.dfp-legend { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); flex: none; }

.dfp-section-toggle { display: flex; width: 100%; align-items: center; gap: 6px; border: 0; background: none; color: inherit; font: inherit; font-size: 11px; font-weight: 650; letter-spacing: .4px; text-transform: uppercase; color: var(--dsw-alias-label-secondary, #57606a); padding: 10px 12px 6px; cursor: pointer; text-align: left; }
.dfp-section-toggle:hover { color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-chevron { transition: transform .12s; flex: none; }
.dfp-chevron[data-open="true"] { transform: rotate(90deg); }

/* --- Formation (member rows): agent-teams delegationTree pattern --- */
.dfp-members { display: flex; flex-direction: column; padding: 0 12px 8px; }
.dfp-member-block { display: flex; flex-direction: column; position: relative; padding: 3px 0 7px; }
.dfp-member-branch { position: absolute; right: 100%; top: 27px; width: 20px; height: 1px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 48%, var(--dsw-alias-border-l2, #eaeef2)); }
.dfp-member-branch:before { content: ""; position: absolute; right: -1px; top: -2px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-member-row { display: grid; grid-template-columns: 40px minmax(0,1fr) auto; align-items: center; gap: 8px; width: 100%; min-height: 46px; border: 0; background: none; color: inherit; font: inherit; text-align: left; padding: 4px 6px; border-radius: 8px; cursor: default; }
.dfp-member-row[data-activity="working"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 6%, transparent); }
.dfp-avatar { position: relative; width: 34px; height: 34px; }
.dfp-initial { width: 34px; height: 34px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; color: #fff; font-size: 14px; font-weight: 600; }
.dfp-state-dot { position: absolute; right: -4px; bottom: -3px; width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--dsw-alias-bg-layer-1, #fff); }
.dfp-state-dot[data-activity="working"] { animation: dfp-pulse 1.8s ease-in-out infinite; }
@keyframes dfp-pulse { 0%, 100% { transform: scale(.9); opacity: .85; } 50% { transform: scale(1.12); opacity: 1; } }
.dfp-member-line { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.dfp-member-name { font-weight: 600; font-size: 13px; }
.dfp-member-role { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-member-state { flex: none; font-size: 11px; color: var(--dsw-alias-label-secondary, #57606a); display: inline-flex; align-items: center; gap: 4px; }
.dfp-member-count { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8b8b94); font-variant-numeric: tabular-nums; flex: none; }

/* --- DAG (DependencyMap pattern) --- */
.dfp-dag-viewport { overflow: auto; padding: 2px 12px 10px; }
.dfp-dag-canvas { position: relative; }
.dfp-dag-edges { position: absolute; inset: 0; }
.dfp-dag-edge { fill: none; stroke: var(--dsw-alias-border-l2, #d0d7de); stroke-width: 1.5; }
.dfp-dag-edge[data-active="true"] { stroke: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node { position: absolute; display: flex; flex-direction: column; justify-content: center; gap: 2px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2, #eaeef2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff); color: inherit; font: inherit; text-align: left; cursor: pointer; overflow: hidden; }
.dfp-dag-node:hover { border-color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node[data-state="running"] { border-color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-dag-node[data-state="completed"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 55%, var(--dsw-alias-border-l2, #eaeef2)); }
.dfp-dag-node[data-state="failed"], .dfp-dag-node[data-state="blocked"] { border-color: var(--dsw-alias-state-error, #cf222e); }
.dfp-dag-head { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); min-width: 0; }
.dfp-dag-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dfp-dag-label { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-dag-running { position: absolute; right: 6px; top: 6px; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-business-primary, #1f6feb); animation: dfp-pulse 1.4s ease-in-out infinite; }

/* --- Stage pipeline as swimlanes: one row per stage, a left rail joins
       them; no curves, no canvas, width-adaptive. --- */
.dfp-lanes { display: flex; flex-direction: column; padding: 2px 12px 8px; }
.dfp-lane { display: grid; grid-template-columns: 18px minmax(0, 1fr); align-items: stretch; }
.dfp-lane-rail { position: relative; display: flex; justify-content: center; }
.dfp-lane-rail::before { content: ""; position: absolute; top: 0; bottom: 0; width: 2px; border-radius: 1px; background: color-mix(in srgb, var(--dsw-alias-border-l2, #d0d7de) 85%, transparent); }
.dfp-lane:first-child .dfp-lane-rail::before { top: 50%; }
.dfp-lane:last-child .dfp-lane-rail::before { bottom: 50%; }
.dfp-lane-dot { position: relative; z-index: 1; align-self: center; width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--dsw-alias-bg-module-platform, #16181d); background: var(--dsw-alias-border-l2, #d0d7de); flex: none; transition: background .15s; }
.dfp-lane-dot[data-state="running"] { background: var(--dsw-alias-state-business-primary, #1f6feb); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 22%, transparent); }
.dfp-lane-dot[data-state="completed"] { background: var(--dsw-alias-state-success, #1a7f37); }
.dfp-lane-dot[data-state="failed"], .dfp-lane-dot[data-state="blocked"] { background: var(--dsw-alias-state-error, #cf222e); }
.dfp-lane-row { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 5px 8px; margin: 2px 0; border: 1px solid transparent; border-radius: 8px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.dfp-lane-row:hover { border-color: var(--dsw-alias-border-l2, #eaeef2); background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 4%, transparent)); }
.dfp-lane-row[data-state="running"] { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 7%, transparent); }
.dfp-lane-row[data-state="failed"], .dfp-lane-row[data-state="blocked"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error, #cf222e) 45%, transparent); }
.dfp-lane-assignee { flex: none; width: 44px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b8b94); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-lane-subject { flex: 1; min-width: 0; font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-lane-meta { flex: none; display: inline-flex; align-items: center; gap: 6px; font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #8b8b94); font-variant-numeric: tabular-nums; }
.dfp-lane-arrow { flex: none; color: var(--dsw-alias-label-tertiary, #8b8b94); font-size: 11px; }

/* --- Task detail popup (agent-teams taskDetail + MemberInspector) --- */
.dfp-detail-scrim { position: fixed; inset: 0; z-index: 9999; background: color-mix(in srgb, #000 38%, transparent); backdrop-filter: blur(10px) saturate(1.2); -webkit-backdrop-filter: blur(10px) saturate(1.2); display: flex; align-items: center; justify-content: center; }
.dfp-detail { position: relative; width: var(--dfp-detail-w, 340px); height: auto; max-height: var(--dfp-detail-h, min(70vh, 520px)); min-width: 280px; min-height: 200px; display: flex; flex-direction: column; overflow: hidden; scrollbar-width: thin; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent)); background: var(--dsw-alias-bg-module-platform, #16181d); box-shadow: 0 16px 48px rgba(0,0,0,0.45); font-size: 12px; }
.dfp-detail-body { flex: 1; overflow-y: auto; scrollbar-width: thin; }
.dfp-detail-resize { position: absolute; right: 3px; bottom: 3px; width: 20px; height: 20px; padding: 2px; border-radius: 6px; cursor: nwse-resize; color: var(--dsw-alias-label-secondary, #57606a); background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 10%, transparent)); z-index: 2; }
.dfp-detail-resize:hover { color: var(--dsw-alias-label-primary, inherit); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 18%, transparent); }
.dfp-detail-head { display: flex; align-items: center; gap: 7px; padding: 12px 14px 8px; flex: none; }
.dfp-detail-id { color: var(--dsw-alias-state-business-primary, #1f6feb); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; font-weight: 700; flex: none; }
.dfp-detail-subject { min-width: 0; flex: 1; font-weight: 650; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dfp-detail-badge { flex: none; border-radius: 4px; padding: 0 6px; font-size: 10px; font-weight: 650; line-height: 16px; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.18)); color: var(--dsw-alias-label-secondary, #57606a); }
.dfp-detail-badge[data-state="running"] { background: var(--dsw-alias-state-business-primary, #1f6feb); color: #fff; }
.dfp-detail-badge[data-state="completed"], .dfp-detail-badge[data-state="passed"] { background: var(--dsw-alias-state-success, #1a7f37); color: #fff; }
.dfp-detail-badge[data-state="failed"], .dfp-detail-badge[data-state="blocked"] { background: var(--dsw-alias-state-error, #cf222e); color: #fff; }
.dfp-detail-close { flex: none; border: 0; background: none; color: var(--dsw-alias-label-tertiary, #8b8b94); font: inherit; font-size: 14px; line-height: 1; padding: 2px 4px; cursor: pointer; border-radius: 4px; }
.dfp-detail-close:hover { color: var(--dsw-alias-label-primary, inherit); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.15)); }
.dfp-detail-body { display: flex; flex-direction: column; gap: 8px; padding: 2px 14px 14px; }
.dfp-detail-meta { display: grid; grid-template-columns: auto 1fr; gap: 3px 10px; align-items: baseline; }
.dfp-detail-label { color: var(--dsw-alias-label-tertiary, #8b8b94); font-size: 11px; }
.dfp-detail-value { color: var(--dsw-alias-label-primary, inherit); min-width: 0; overflow-wrap: break-word; }
.dfp-detail-value[data-mono="true"] { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.dfp-detail-section { color: var(--dsw-alias-label-tertiary, #8b8b94); font-size: 10px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase; margin-top: 4px; }
.dfp-detail-summary { color: var(--dsw-alias-label-secondary, #57606a); line-height: 1.55; overflow-wrap: anywhere; }
.dfp-detail-prompt { color: var(--dsw-alias-label-secondary, #57606a); line-height: 1.55; overflow-wrap: anywhere; font-size: 11.5px; }
.dfp-md-p { white-space: pre-wrap; margin: 2px 0; }
.dfp-md-h { font-weight: 700; color: var(--dsw-alias-label-primary, inherit); font-size: 11.5px; margin: 6px 0 3px; white-space: pre-wrap; }
.dfp-md-h:first-child { margin-top: 0; }
.dfp-md-hr { border-top: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent)); margin: 6px 0; }
.dfp-md-pre { background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, transparent)); border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); border-radius: 6px; padding: 6px 8px; margin: 4px 0; overflow-x: auto; font-size: 11px; line-height: 1.5; }
.dfp-md-pre code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre; }
.dfp-md-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 6%, transparent)); border-radius: 4px; padding: 1px 4px; }
.dfp-detail-prompt ul, .dfp-detail-prompt ol { margin: 2px 0; padding-left: 18px; display: flex; flex-direction: column; gap: 2px; }
.dfp-detail-prompt li::marker { color: var(--dsw-alias-label-tertiary, #8b8b94); }
.dfp-detail-exec { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); border-radius: 7px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 4%, transparent)); }
.dfp-detail-exec-error { color: var(--dsw-alias-state-error, #cf222e); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.dfp-detail-exec-note { color: var(--dsw-alias-label-secondary, #57606a); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.dfp-detail-exec-head { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.dfp-detail-exec-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dfp-detail-exec-meta { color: var(--dsw-alias-label-tertiary, #8b8b94); font-size: 10.5px; margin-left: auto; font-variant-numeric: tabular-nums; }

/* --- Formation graph (agent-teams live-graph layout): captain on top,
       member cards fanned below, edges tinted by member state. --- */
.dfp-graph-viewport { overflow-x: auto; overflow-y: hidden; padding: 2px 12px 10px; }
.dfp-graph-canvas { position: relative; margin: 0 auto; }
.dfp-graph-edges { position: absolute; inset: 0; }
.dfp-graph-edge { fill: none; stroke-width: 2; stroke-linecap: round; transition: stroke-opacity .2s ease-in-out; }
.dfp-graph-edge-flow { fill: none; stroke-width: 2.5; stroke-linecap: round; stroke-dasharray: 3 9; animation: dfp-edge-flow .8s linear infinite; filter: drop-shadow(0 0 3px currentColor); }
@keyframes dfp-edge-flow { to { stroke-dashoffset: -12px; } }
@media (prefers-reduced-motion: reduce) { .dfp-graph-edge-flow { animation: none; } }
.dfp-gnode { position: absolute; display: flex; flex-direction: column; gap: 3px; padding: 6px 8px; border: 1px solid color-mix(in srgb, var(--accent, currentColor) 25%, var(--dsw-alias-border-l2, #eaeef2)); border-radius: 9px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 4%, transparent)); color: inherit; font: inherit; text-align: left; cursor: pointer; overflow: hidden; transition: border-color .2s ease-in-out, box-shadow .2s ease-in-out; }
.dfp-gnode:hover { border-color: var(--dsw-alias-state-business-primary, #1f6feb); }
.dfp-gnode[data-state="running"] { border-color: var(--accent, var(--dsw-alias-state-business-primary, #1f6feb)); box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent, #1f6feb) 35%, transparent); }
.dfp-gnode[data-state="completed"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success, #1a7f37) 55%, var(--dsw-alias-border-l2, #eaeef2)); }
.dfp-gnode[data-state="failed"], .dfp-gnode[data-state="blocked"] { border-color: var(--dsw-alias-state-error, #cf222e); }
.dfp-gnode-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dfp-gnode-initial { width: 18px; height: 18px; border-radius: 50%; color: #fff; font-size: 10px; font-weight: 600; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dfp-gnode-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dfp-gnode-name { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.dfp-gnode-count { font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #8b8b94); flex: none; font-variant-numeric: tabular-nums; }
.dfp-gnode-summary { font-size: 10.5px; line-height: 1.35; color: var(--dsw-alias-label-secondary, #57606a); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.dfp-gnode-meta { display: flex; align-items: center; gap: 5px; font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #8b8b94); white-space: nowrap; overflow: hidden; flex: none; margin-top: auto; }
`

function usePanelStyle() {
  useEffect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-ics-devflow')
    style.textContent = CSS_TEXT
    document.head.appendChild(style)
    return () => style.remove()
  }, [])
}

function Chevron({ open }) {
  return (
    <svg
      className="dfp-chevron"
      data-open={open}
      width="9"
      height="9"
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M3.5 2l3 3-3 3" />
    </svg>
  )
}

function Chip({ tone = 'neutral', children, title }) {
  return (
    <span className="dfp-chip" data-tone={tone} title={title}>{children}</span>
  )
}

/* ------------------------------------------------------------------ */
/* DependencyMap (agent-teams DAG): columns are depth stages, edges    */
/* are cubic curves, nodes are stage cards with state dots.            */
/* ------------------------------------------------------------------ */

/**
 * Stage pipeline as swimlanes: one row per stage in run order, joined by a
 * left rail of dots instead of drawn curves. Pure flex/grid — the width
 * adapts to the panel, and there is nothing to scroll horizontally.
 */
function DependencyMap({ tasks, onSelectTask }) {
  const [open, setOpen] = useState(true)
  if (tasks.length === 0) return null
  return (
    <section>
      <button
        type="button"
        className="dfp-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <Chevron open={open} />
        <span>阶段流水线</span>
        <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginLeft: 'auto' }}>点击查看详情</span>
      </button>
      {!open ? null : (
        <div className="dfp-lanes">
          {tasks.map(task => {
            const tone = taskTone(task.state, task.status)
            const duration = stageDurationFromTask(task)
            return (
              <div key={task.id} className="dfp-lane">
                <span className="dfp-lane-rail" aria-hidden>
                  <span className="dfp-lane-dot" data-state={tone} />
                </span>
                <button
                  type="button"
                  className="dfp-lane-row"
                  data-state={tone}
                  data-task-id={task.id}
                  onClick={() => onSelectTask?.(task.id)}
                  title={task.resultSummary || task.subject}
                >
                  <span className="dfp-lane-assignee">{task.assignee || '未认领'}</span>
                  <span className="dfp-lane-subject">{task.taskBrief || task.subject}</span>
                  <span className="dfp-lane-meta">
                    {task.state === 'running' ? <span className="dfp-dag-running" style={{ position: 'static' }} /> : null}
                    {duration ? <span>{duration}</span> : null}
                    {task.round ? <span>第 {task.round} 轮</span> : null}
                    <span className="dfp-dag-dot" style={{ background: stateColor(tone) }} />
                  </span>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* ProgressOverview: one segment per task, agent-teams legend.         */
/* ------------------------------------------------------------------ */

function ProgressOverview({ tasks }) {
  if (tasks.length === 0) return null
  const running = tasks.filter(task => task.state === 'running').length
  const blocked = tasks.filter(task => task.state === 'blocked' || task.status === 'failed').length
  const completed = tasks.filter(task => task.status === 'completed' || task.state === 'completed').length
  return (
    <div className="dfp-progress" data-progress-summary>
      <span className="dfp-segments" aria-hidden>
        {tasks.map(task => (
          <span
            key={task.id}
            className="dfp-segment"
            data-state={taskTone(task.state, task.status)}
            style={{ '--seg': stateColor(taskTone(task.state, task.status)) }}
          />
        ))}
      </span>
      <span className="dfp-legend">
        {completed}/{tasks.length}{running > 0 ? ` · 运行 ${running}` : ''}{blocked > 0 ? ` · 受阻 ${blocked}` : ''}
      </span>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* TaskDetail popup (agent-teams taskDetail + MemberInspector fusion): */
/* click a DAG node / member row / assignment chip → full record.      */
/* ------------------------------------------------------------------ */

function formatTime(value) {
  if (!value) return null
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return String(value)
  }
}

const DETAIL_SIZE_KEY = 'dsh-ics-devflow/detail-size'

function readStoredDetailSize() {
  try {
    const raw = JSON.parse(localStorage.getItem(DETAIL_SIZE_KEY) ?? '')
    return Number.isFinite(raw?.w) && Number.isFinite(raw?.h) ? raw : null
  } catch {
    return null
  }
}

function MetaRow({ label, value, mono = false }) {
  if (value === undefined || value === null || value === '') return null
  return (
    <>
      <span className="dfp-detail-label">{label}</span>
      <span className="dfp-detail-value" data-mono={mono || undefined}>{value}</span>
    </>
  )
}

/* --- Minimal markdown for the task-detail prompt block. Dispatch prompts
   are orchestrator-written markdown (=== banners, lists, `code`, **bold**,
   fenced blocks) and used to render as one flat pre-wrap string. Rendering
   to React elements keeps ledger content escaped — no dangerouslySetInnerHTML.
   The `h` indirection lets tests run the parser without React. --- */
export function mdInline(text, h) {
  const nodes = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let match
  let key = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    if (token.charCodeAt(0) === 96) nodes.push(h('code', { key: `c${key++}`, className: 'dfp-md-code' }, token.slice(1, -1)))
    else nodes.push(h('strong', { key: `b${key++}` }, token.slice(2, -2)))
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

export function mdBlocks(text, h) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let para = null
  let list = null
  let fence = null
  const flushPara = () => {
    if (para) {
      out.push(h('div', { key: `p${out.length}`, className: 'dfp-md-p' }, mdInline(para.join('\n'), h)))
      para = null
    }
  }
  const flushList = () => {
    if (list) {
      out.push(h(list.ordered ? 'ol' : 'ul', { key: `l${out.length}` },
        list.items.map((item, index) => h('li', { key: String(index) }, mdInline(item, h)))))
      list = null
    }
  }
  const heading = content => {
    flushPara(); flushList()
    out.push(h('div', { key: `h${out.length}`, className: 'dfp-md-h' }, mdInline(content, h)))
  }
  for (const raw of lines) {
    if (fence !== null) {
      if (/^(```|~~~)/.test(raw)) {
        out.push(h('pre', { key: `f${out.length}`, className: 'dfp-md-pre' }, h('code', null, fence.join('\n'))))
        fence = null
      } else fence.push(raw)
      continue
    }
    if (/^(```|~~~)/.test(raw)) { flushPara(); flushList(); fence = []; continue }
    const hash = raw.match(/^#{1,6}\s+(.*)$/)
    const banner = raw.match(/^(?:={2,}|-{3,})\s*(\S.*?)\s*(?:={2,}|-{3,})$/)
    if (hash) heading(hash[1])
    else if (banner) heading(banner[1])
    else if (/^(={3,}|-{3,})$/.test(raw.trim())) {
      flushPara(); flushList()
      out.push(h('div', { key: `r${out.length}`, className: 'dfp-md-hr' }))
    } else if (/^[-*]\s+(.*)$/.test(raw)) {
      flushPara()
      const item = raw.replace(/^[-*]\s+/, '')
      if (!list || list.ordered) { flushList(); list = { ordered: false, items: [] } }
      list.items.push(item)
    } else if (/^\d+[.)]\s+(.*)$/.test(raw)) {
      flushPara()
      const item = raw.replace(/^\d+[.)]\s+/, '')
      if (!list || !list.ordered) { flushList(); list = { ordered: true, items: [] } }
      list.items.push(item)
    } else if (raw.trim() === '') { flushPara(); flushList() } else {
      flushList()
      if (para === null) para = []
      para.push(raw)
    }
  }
  if (fence !== null) out.push(h('pre', { key: `f${out.length}`, className: 'dfp-md-pre' }, h('code', null, fence.join('\n'))))
  flushPara()
  flushList()
  return out
}

function TaskDetailPopup({ record, onClose }) {
  const stored = useRef(readStoredDetailSize())
  const [size, setSize] = useState(stored.current ?? {})
  const resizeState = useRef(null)
  const startResize = event => {
    event.preventDefault()
    event.stopPropagation()
    const box = event.currentTarget.closest('.dfp-detail')?.getBoundingClientRect()
    if (!box) return
    resizeState.current = {
      startX: event.clientX,
      startY: event.clientY,
      baseW: box.width,
      baseH: box.height,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const moveResize = event => {
    const state = resizeState.current
    if (!state) return
    const width = Math.min(Math.max(280, state.baseW + (event.clientX - state.startX)), Math.max(280, window.innerWidth - 48))
    const height = Math.min(Math.max(200, state.baseH + (event.clientY - state.startY)), Math.max(200, Math.round(window.innerHeight * 0.92)))
    setSize({ w: width, h: height })
  }
  const endResize = () => {
    if (!resizeState.current) return
    resizeState.current = null
    setSize(current => {
      if (current.w && current.h) {
        try { localStorage.setItem(DETAIL_SIZE_KEY, JSON.stringify(current)) } catch {}
      }
      return current
    })
  }
  if (!record) return null
  const tone = taskTone(record.state, record.status)
  const executions = Array.isArray(record.executions) ? record.executions : []
  const style = {}
  if (size.w) style['--dfp-detail-w'] = `${size.w}px`
  if (size.h) style['--dfp-detail-h'] = `${size.h}px`
  // Portal to document.body: an ancestor with `backdrop-filter` (the badge
  // popover's frosted glass) becomes the containing block for fixed
  // positioning, which dragged the scrim with the scroll container. Mounting
  // outside that subtree makes `position: fixed` viewport-relative again.
  return createPortal(
    <div
      className="dfp-detail-scrim"
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <section className="dfp-detail" data-task-detail={record.id} role="dialog" aria-label={record.subject || record.id} style={style}>
        <header className="dfp-detail-head">
          <span className="dfp-detail-id">{record.id?.slice(0, 8)}</span>
          <span className="dfp-detail-subject" title={record.subject || record.taskTitle}>{record.subject || record.taskTitle}</span>
          <span className="dfp-detail-badge" data-state={tone}>{stateLabel(record.status)}</span>
          <button type="button" className="dfp-detail-close" aria-label="关闭" onClick={onClose}>✕</button>
        </header>
        <div className="dfp-detail-body">
          <div className="dfp-detail-meta">
            <MetaRow label="角色" value={record.role || record.label} />
            <MetaRow label="子代理" value={record.subagentName} mono />
            <MetaRow label="轮次" value={record.round ? `第 ${record.round} 轮` : undefined} />
            <MetaRow label="代码版本" value={record.codeVersion?.slice(0, 12)} mono />
            <MetaRow
              label="上下游"
              value={
                (record.dependencies?.length ?? 0) === 0 && (record.dependents?.length ?? 0) === 0
                  ? null
                  : [
                    (record.dependencies?.length ?? 0) > 0 ? `← ${record.dependencies.length} 个上游` : '',
                    (record.dependents?.length ?? 0) > 0 ? `→ ${record.dependents.length} 个下游` : '',
                  ].filter(Boolean).join('，')
              }
            />
            <MetaRow label="开始" value={formatTime(record.startedAt)} />
            <MetaRow label="结束" value={formatTime(record.endedAt)} />
          </div>
          {record.prompt ? (
            <>
              <div className="dfp-detail-section">任务指令</div>
              <div className="dfp-detail-prompt">{mdBlocks(record.prompt, createElement)}</div>
            </>
          ) : null}
          {record.resultSummary ? (
            <>
              <div className="dfp-detail-section">阶段结论</div>
              <div className="dfp-detail-summary">{mdBlocks(record.resultSummary, createElement)}</div>
            </>
          ) : null}
          {executions.length > 0 ? (
            <>
              <div className="dfp-detail-section">执行记录</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {executions.slice().reverse().map(execution => {
                  const running = execution.endedAt === undefined
                  const failed = !running && execution.result !== 'succeeded'
                  // record-external-outcome stores the outcome summary in the
                  // execution's `error` slot for succeeded runs too — only a
                  // genuinely failed run earns the red treatment.
                  const note = failed ? execution.error : undefined
                  // The succeeded run's note duplicates the 阶段结论 block above
                  // for external outcomes; only render it when it adds text.
                  const summary = !failed && execution.error && execution.error.trim() !== (record.resultSummary ?? '').trim()
                    ? execution.error : undefined
                  return (
                    <div key={execution.id} className="dfp-detail-exec">
                      <span className="dfp-detail-exec-head">
                        <span
                          className="dfp-detail-exec-dot"
                          style={{ background: running
                            ? 'var(--dsw-alias-state-business-primary, #1f6feb)'
                            : execution.result === 'succeeded' ? 'var(--dsw-alias-state-success, #1a7f37)' : 'var(--dsw-alias-state-error, #cf222e)' }}
                        />
                        <span>
                          {running ? '执行中'
                            : execution.result === 'succeeded' ? '成功' : execution.error ? '失败' : '结束'}
                          {execution.external ? '（外部回填）' : ''}
                        </span>
                        <span className="dfp-detail-exec-meta">
                          {formatTime(execution.startedAt)}{execution.endedAt ? ` – ${formatTime(execution.endedAt)}` : ' – …'}
                        </span>
                      </span>
                      {summary ? (
                        <div className="dfp-detail-exec-note">{mdBlocks(summary, createElement)}</div>
                      ) : null}
                      {note ? (
                        <div className="dfp-detail-exec-error">{mdBlocks(note, createElement)}</div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </>
          ) : null}
          {executions.length === 0 && !record.resultSummary ? (
            <div style={{ color: 'var(--dsw-alias-label-tertiary, #8b8b94)', fontSize: 11 }}>
              尚未开始执行，等待上游阶段完成
            </div>
          ) : null}
        </div>
        <svg
          className="dfp-detail-resize"
          viewBox="0 0 16 16"
          aria-hidden
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
        >
          <path d="M14 6 6 14M14 10l-4 4M14 14h-.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
        </svg>
      </section>
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------------ */
/* FormationGraph (agent-teams live-graph layout): captain card on
/* top, member cards fanned below, edges tinted by member state.
/* DevFlow has no live token telemetry for subagents (they run outside
/* the ledger), so cards show real ledger facts: duration, rounds,
/* executions, code version — never invented numbers.
/* ------------------------------------------------------------------ */

const GNODE_WIDTH = 168
const GNODE_HEIGHT = 78
/** Vertical band reserved between the captain and the first member row. */
const GNODE_TOP = 100
const GNODE_GAP_X = 56
const GNODE_GAP_Y = 26
const GRAPH_ROW_CAP = 2

/** Ledger timestamps are epoch millis; board snapshots may carry ISO strings. */
function toTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`
}

function durationBetween(start, end) {
  const from = toTime(start)
  const to = toTime(end) ?? (end === undefined ? Date.now() : null)
  if (from === null || to === null) return null
  return formatDuration(Math.max(0, Math.round((to - from) / 1000)))
}

/** One-line task brief. The server distills it from what the orchestrator
    actually dispatched to the stage (upstream conclusion or mission + role
    label) — distinct per stage, unlike the shared card title. Falls back to
    the title-based phrase when the field is absent (old checkpoints). */
function gnodeSummary(member, fallbackTitle) {
  const brief = String(member?.taskBrief ?? '').trim()
  if (brief) return brief
  return taskPhrase(member?.taskTitle ?? fallbackTitle, member?.name)
}

function stripTitleLabel(title, label) {
  const text = String(title ?? '').trim()
  if (!label) return text
  return text.startsWith(`${label} · `) ? text.slice(label.length + 3) : text
}

/** Task phrase for a member card: the subcard title minus the role prefix,
    or the requirement title for the captain. */
function memberTaskTitle(member, teamTitle) {
  if (member.role === 'captain') return String(teamTitle ?? '').trim()
  return stripTitleLabel(member.taskTitle ?? '', member.name).trim()
}

/** Requirement titles often open with a ticket code (`BASE-P4-TEST-001`);
    it carries no task identity, so cut it for the one-line summary. */
function taskPhrase(title, label) {
  const text = stripTitleLabel(title, label)
  return text.replace(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

function graphToneColor(state, status) {
  return stateColor(taskTone(state, status))
}

function lastStageExecution(stage) {
  const list = Array.isArray(stage.executions) ? stage.executions : []
  return list.length > 0 ? list[list.length - 1] : undefined
}

/** Total time spent on a stage: every finished execution summed, plus an
    open execution counted live (up to now). A running stage whose ledger row
    is only written at back-fill falls back to the checkpoint's dispatch time,
    so the card ticks from the moment the stage actually started. Returns
    seconds or null. */
function stageTotalSeconds(stage, now = Date.now()) {
  const list = Array.isArray(stage.executions) ? stage.executions : []
  let total = 0
  let seen = false
  for (const execution of list) {
    const from = toTime(execution?.startedAt)
    if (from === null) continue
    const to = toTime(execution?.endedAt) ?? (execution?.endedAt === undefined ? now : null)
    if (to === null) continue
    total += Math.max(0, to - from)
    seen = true
  }
  if (!seen) {
    // No usable ledger rows yet — a dispatched-but-unrecorded stage: count
    // live from the dispatch timestamp (running only, never for settled cards).
    const dispatched = toTime(stage?.dispatchedAt)
    const running = ['starting', 'running', 'uncertain'].includes(stage?.status ?? '')
      || stage?.activity === 'working'
    if (dispatched !== null && running) return Math.max(0, Math.round((now - dispatched) / 1000))
    return null
  }
  return Math.round(total / 1000)
}

function stageDuration(stage) {
  const seconds = stageTotalSeconds(stage)
  return seconds === null ? null : formatDuration(seconds)
}

/** Duration for a chain task (which carries `executions` from the stage). */
function stageDurationFromTask(task) {
  if (!Array.isArray(task?.executions) || task.executions.length === 0) return null
  return stageDuration(task)
}

function FormationGraph({ team, onSelectRecord }) {
  const [open, setOpen] = useState(true)
  const members = Array.isArray(team.members) ? team.members : []
  const stages = Array.isArray(team.stages) ? team.stages : []
  // One heartbeat for every open execution: keeps running cards' elapsed
  // time ticking without re-deriving the whole layout.
  const [now, setNow] = useState(() => Date.now())
  const hasOpenExecution = useMemo(
    () => stages.some(stage => (Array.isArray(stage.executions) ? stage.executions : [])
      .some(execution => execution?.startedAt !== undefined && execution?.endedAt === undefined))
      || stages.some(stage => stage?.dispatchedAt !== undefined
        && ['starting', 'running', 'uncertain'].includes(stage.status ?? '')),
    [stages],
  )
  useEffect(() => {
    if (!hasOpenExecution) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasOpenExecution])
  const captain = members.find(member => member.role === 'captain')
  const stationMembers = members.filter(member => member.role !== 'captain')
  const teamTitle = String(team.title ?? '').trim()

  const layout = useMemo(() => {
    // Captain centered on top; members fan left→right below, at most two
    // cards per row with generous gutters so edges never cross a card.
    const perRow = GRAPH_ROW_CAP
    const rows = Math.max(1, Math.ceil(stationMembers.length / perRow))
    const canvasWidth = Math.max(
      GNODE_WIDTH * perRow + GNODE_GAP_X * (perRow - 1),
      GNODE_WIDTH + 32,
    )
    const canvasHeight = GNODE_TOP + rows * GNODE_HEIGHT + (rows - 1) * GNODE_GAP_Y
    const pipelineLabel = String(team.pipeline ?? '').trim()
    const nodes = []
    const nodeExtras = new Map()
    if (captain) {
      nodes.push({
        member: captain,
        stage: null,
        x: canvasWidth / 2 - GNODE_WIDTH / 2,
        y: 0,
      })
      nodeExtras.set(captain.id, {
        // Captain: the requirement is the summary; progress lives in the
        // done/total chip — no duration/round/「待启动」 line at all.
        summary: taskPhrase(teamTitle) || undefined,
        summaryTitle: teamTitle,
        meta: <span>{pipelineLabel}</span>,
      })
    }
    stationMembers.forEach((member, index) => {
      const row = Math.floor(index / perRow)
      const rowStart = row * perRow
      const rowCount = Math.min(perRow, stationMembers.length - rowStart)
      const rowSpan = rowCount * GNODE_WIDTH + (rowCount - 1) * GNODE_GAP_X
      const stage = stages.find(stage => stage.taskId === member.id) ?? null
      nodes.push({
        member,
        stage,
        x: canvasWidth / 2 - rowSpan / 2 + (index - rowStart) * (GNODE_WIDTH + GNODE_GAP_X),
        y: GNODE_TOP + row * (GNODE_HEIGHT + GNODE_GAP_Y),
      })
      const seconds = stage ? stageTotalSeconds(stage, now) : null
      const duration = seconds === null ? null : formatDuration(seconds)
      const executionCount = Array.isArray(stage?.executions) ? stage.executions.length : 0
      const running = member.activity === 'working'
        || ['starting', 'running', 'uncertain'].includes(member.taskStatus ?? '')
      nodeExtras.set(member.id, {
        summary: gnodeSummary(member, stage?.title) || undefined,
        summaryTitle: member.resultSummary
          ? String(member.resultSummary).replace(/\s+/g, ' ').trim()
          : memberTaskTitle(member, teamTitle),
        meta: (
          <>
            {duration ? <span>{duration}</span> : null}
            {member.round ? <span>第 {member.round} 轮</span> : null}
            {executionCount > 1 ? <span>{executionCount} 次执行</span> : null}
            {!duration && !member.round ? <span>{running ? '进行中' : ''}</span> : null}
          </>
        ),
      })
    })
    const positions = new Map(nodes.map(node => [node.member.id, node]))
    const edges = []
    for (const node of nodes) {
      if (node.member.role === 'captain') continue
      const source = positions.get(captain?.id ?? '')
      const target = node
      if (!source) continue
      const x1 = source.x + GNODE_WIDTH / 2
      const y1 = source.y + GNODE_HEIGHT
      const x2 = target.x + GNODE_WIDTH / 2
      const y2 = target.y
      const running = target.member.activity === 'working'
        || ['starting', 'running', 'uncertain'].includes(target.member.taskStatus ?? '')
      // One smooth curve per edge, origin → target top. Different endpoints
      // never overlap; a centered target collapses to a straight drop. No
      // orthogonal detours — those wiggled and merged.
      const bend = Math.max(24, (y2 - y1) * 0.5)
      edges.push({
        id: node.member.id,
        path: `M${x1} ${y1}C${x1} ${y1 + bend},${x2} ${y2 - bend},${x2} ${y2}`,
        accent: accentOf(node.member.id),
        running,
      })
    }
    return {
      width: canvasWidth,
      height: canvasHeight,
      nodes: nodes.map(node => ({ ...node, ...nodeExtras.get(node.member.id) })),
      edges,
    }
  }, [captain, stationMembers, stages, teamTitle, now])
  if (!captain || stationMembers.length === 0) return null
  return (
    <section>
      <button
        type="button"
        className="dfp-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <Chevron open={open} />
        <span>编队网络</span>
        <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginLeft: 'auto' }}>点击成员查看详情</span>
      </button>
      {!open ? null : (
        <div className="dfp-graph-viewport">
          <div className="dfp-graph-canvas" style={{ width: layout.width, height: layout.height }}>
            <svg className="dfp-graph-edges" width={layout.width} height={layout.height} aria-hidden>
              {layout.edges.map(edge => (
                <g key={edge.id} className="dfp-graph-edge-group" data-running={edge.running || undefined}>
                  {/* Running edges dim their base so the bright flow dashes
                      reading on top are actually visible as movement. */}
                  <path className="dfp-graph-edge" d={edge.path} stroke={edge.accent} opacity={edge.running ? 0.3 : 0.55} />
                  {edge.running ? (
                    <path className="dfp-graph-edge-flow" d={edge.path} stroke={edge.accent} style={{ color: edge.accent }} />
                  ) : null}
                </g>
              ))}
            </svg>
            {layout.nodes.map(({ member, stage, x, y, summary, summaryTitle, meta }) => {
              const running = member.activity === 'working'
                || ['starting', 'running', 'uncertain'].includes(member.taskStatus ?? '')
              const record = stage
                ? { ...stage, id: stage.taskId, subject: stage.title, state: member.state }
                : { ...member, id: member.id, subject: member.name, state: member.state, status: '' }
              return (
                <button
                  key={member.id}
                  type="button"
                  className="dfp-gnode"
                  style={{ left: x, top: y, width: GNODE_WIDTH, height: GNODE_HEIGHT, '--accent': accentOf(member.id) }}
                  data-state={running ? 'running' : taskTone(member.state, member.taskStatus ?? '')}
                  onClick={() => onSelectRecord?.(record)}
                >
                  <span className="dfp-gnode-head">
                    <span className="dfp-gnode-initial" style={{ background: accentOf(member.id) }}>{memberInitial(member)}</span>
                    <span
                      className="dfp-gnode-dot"
                      style={{ background: running ? 'var(--dsw-alias-state-success, #3fb950)' : graphToneColor(member.state, member.taskStatus ?? '') }}
                    />
                    <span className="dfp-gnode-name" title={member.name}>{member.name}</span>
                    <span className="dfp-gnode-count">{member.done}/{member.total}</span>
                  </span>
                  {summary ? <span className="dfp-gnode-summary" title={summaryTitle}>{summary}</span> : null}
                  <span className="dfp-gnode-meta">{meta}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* TeamSection: formation (member rows) — avatar + name/role + state + */
/* done/total, agent-teams TeamSection pattern.                        */
/* ------------------------------------------------------------------ */

function MemberRow({ member, onInspect }) {
  const working = member.activity === 'working'
  const clickable = typeof onInspect === 'function' && member.role !== 'captain'
  return (
    <div className="dfp-member-block" data-activity={member.activity}>
      <span className="dfp-member-branch" aria-hidden />
      <div
        className="dfp-member-row"
        data-activity={member.activity}
        onClick={clickable ? () => onInspect(member.id) : undefined}
        style={clickable ? { cursor: 'pointer' } : undefined}
        title={clickable ? '查看阶段详情' : undefined}
      >
        <span className="dfp-avatar">
          <span className="dfp-initial" style={{ background: accentOf(member.id) }}>{memberInitial(member)}</span>
          <span
            className="dfp-state-dot"
            data-activity={member.activity}
            style={{ background: working ? 'var(--dsw-alias-state-success, #3fb950)' : 'var(--dsw-alias-label-tertiary, #8b8b94)' }}
          />
        </span>
        <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <span className="dfp-member-line">
            <span className="dfp-member-name">{member.name}</span>
            {member.role ? <span className="dfp-member-role">{member.role}</span> : null}
          </span>
          <span className="dfp-member-state" data-activity={member.activity}>
            {working ? '● 执行任务中' : '○ 空闲'}
          </span>
        </span>
        <span className="dfp-member-count">{member.done}/{member.total}</span>
      </div>
    </div>
  )
}

function FormationSection({ members, onInspect }) {
  const [open, setOpen] = useState(true)
  const workingCount = members.filter(member => member.activity === 'working').length
  return (
    <section>
      <button
        type="button"
        className="dfp-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <Chevron open={open} />
        <span>成员编队</span>
        <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, marginLeft: 'auto' }}>
          {members.length} 名{workingCount > 0 ? ` · ${workingCount} 个在工作` : ''}
        </span>
      </button>
      {!open ? null : (
        <div className="dfp-members">
          {members.map(member => <MemberRow key={member.id} member={member} onInspect={onInspect} />)}
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Team card: header + progress + DAG + formation (TeamSection order). */
/* ------------------------------------------------------------------ */

/**
 * Team list ordering: newest first. Within one session the ledger order is
 * creation order, so reversing puts the latest `/devflow-team` at the top;
 * across sessions, the newest team (largest startedAt) leads the whole list.
 * Pure so tests can pin it.
 *
 * @param {object[]} teams projected teams (each may carry startedAt)
 * @returns {object[]} new array, newest team first
 */
export function sortTeamsForBadge(teams) {
  // Number() guards against a corrupt ledger carrying string/NaN timestamps:
  // a NaN comparator result would make V8's sort order implementation-defined.
  return [...teams].sort((left, right) => (Number(right.startedAt) || 0) - (Number(left.startedAt) || 0))
}

/**
 * Team lifecycle chip. The checkpoint's phase is the protocol's own truth:
 * `ready` = not started, `active` = running, `ready-to-finish` = every stage
 * passed and `devflow_result(check)` succeeded — the team is done, not
 * "ready to start". Historic teams without a checkpoint fall back to the
 * stage/card reading. `failed`/`blocked` final verdicts outrank the phase,
 * which never flips on a rejected round.
 */
function PhaseChip({ team }) {
  if (team.brokenCheckpoint) return <Chip tone="warning">检查点异常</Chip>
  const stages = Array.isArray(team.stages) ? team.stages : []
  const failed = stages.some(stage => ['failed', 'blocked'].includes(stage.status))
  if (failed) return <Chip tone="warning">存在问题</Chip>
  if (team.phase === 'ready-to-finish') return <Chip tone="done">已完成</Chip>
  if (team.phase === 'active') return <Chip tone="active">进行中</Chip>
  const allDone = stages.length > 0 && stages.every(stage => stage.status === 'passed' || stage.cardStatus === 'done')
  if (allDone) return <Chip tone="done">已完成</Chip>
  return <Chip tone="neutral">已就绪</Chip>
}

function TeamCard({ team, isCurrent = false, collapsible = false, onArchive }) {
  const tasks = Array.isArray(team.tasks) ? team.tasks : []
  const members = Array.isArray(team.members) ? team.members : []
  const stages = Array.isArray(team.stages) ? team.stages : []
  const [expanded, setExpanded] = useState(!collapsible)
  const [detailRecord, setDetailRecord] = useState(null)
  const [confirming, setConfirming] = useState(false)
  const toggleExpanded = () => setExpanded(value => !value)
  const openTaskDetail = taskId => {
    const task = tasks.find(item => item.id === taskId)
    const stage = stages.find(item => item.taskId === taskId)
    if (!task) return
    setDetailRecord({ ...stage, ...task, id: task.id, subject: task.subject })
  }
  const openMemberDetail = memberId => {
    const stage = stages.find(item => item.taskId === memberId)
    if (!stage) return
    setDetailRecord({ ...stage, id: stage.taskId, subject: stage.title, state: stage.status })
  }
  const header = (
    <header
      className="dfp-team-head"
      onClick={collapsible ? toggleExpanded : undefined}
      style={collapsible ? { cursor: 'pointer' } : undefined}
    >
      {collapsible ? <Chevron open={expanded} /> : null}
      <span className="dfp-team-name" title={team.title}>{team.title}</span>
      {isCurrent ? <Chip tone="active">当前</Chip> : null}
      {team.pipeline ? <Chip tone="pipeline">{PIPELINE_LABELS[team.pipeline] ?? team.pipeline}</Chip> : null}
      <PhaseChip team={team} />
      {onArchive ? (
        confirming ? (
          <span
            className="dfp-archive-confirm"
            role="group"
            style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}
            onClick={event => event.stopPropagation()}
          >
            <button type="button" className="dfp-archive-btn" style={{ color: 'var(--dsw-alias-state-error, #cf222e)' }}
              onClick={() => { setConfirming(false); onArchive(team.rootTaskId) }}>删除</button>
            <button type="button" className="dfp-archive-btn" onClick={() => setConfirming(false)}>取消</button>
          </span>
        ) : (
          <button
            type="button"
            className="dfp-archive-btn"
            title="删除该团队：从面板和流程中移除"
            aria-label="删除该团队"
            onClick={event => { event.stopPropagation(); setConfirming(true) }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3 6h18" />
              <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6" />
              <path d="M14 11v6" />
            </svg>
          </button>
        )
      ) : null}
    </header>
  )
  if (collapsible && !expanded) {
    return (
      <section className="dfp-team" data-team-id={team.rootTaskId}>{header}</section>
    )
  }
  return (
    <section className="dfp-team" data-team-id={team.rootTaskId}>
      {header}
      {team.brokenCheckpoint ? (
        <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--dsw-alias-state-error, #cf222e)' }}>
          ⚠ {team.brokenCheckpoint}
        </div>
      ) : null}
      <ProgressOverview tasks={tasks} />
      <FormationGraph team={team} onSelectRecord={setDetailRecord} />
      <DependencyMap tasks={tasks} onSelectTask={openTaskDetail} />
      <FormationSection members={members} onInspect={openMemberDetail} />
      <TaskDetailPopup record={detailRecord} onClose={() => setDetailRecord(null)} />
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Polling hook: pass `sessionId` for a session-filtered poll (sidebar
   tab); omit it to poll every team (badge).                          */

function useDevflowState(sessionId) {
  usePanelStyle()

  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const pollRef = useRef(null)

  useEffect(() => {
    if (sessionId === null) {
      // Sidebar fail-closed: uiSession unavailable — show the empty state
      // instead of an unfiltered poll that would leak other sessions.
      setState({ teams: [], source: 'unavailable' })
      setError(null)
      return
    }
    const handle = pollState('/plugins/dsh-ics-devflow/state', { sessionId: sessionId ?? undefined })
    pollRef.current = handle
    handle.firstTick.then(body => {
      setState(body)
      setError(handle.error)
    })
    return () => {
      pollRef.current = null
      handle.stop()
    }
  }, [sessionId])

  useEffect(() => {
    const id = setInterval(() => {
      const handle = pollRef.current
      if (!handle) return
      if (handle.state && handle.state !== state) setState(handle.state)
      setError(handle.error)
    }, 1500)
    return () => clearInterval(id)
  }, [state])

  return {
    teams: state?.teams ?? [],
    source: state?.source ?? 'unavailable',
    error,
  }
}

function HeaderRow({ source, error }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
      <span
        aria-hidden
        style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 22, height: 22, borderRadius: 6, flex: 'none',
          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 12%, transparent)',
          color: 'var(--dsw-alias-state-business-primary, #1f6feb)',
        }}
      >
        {compassSvg(14)}
      </span>
      <span style={{ fontWeight: 650, fontSize: 13, letterSpacing: '.2px' }}>DevFlow</span>
      {SOURCE_HINTS[source] ? (
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #8b8b94)' }}>{SOURCE_HINTS[source]}</span>
      ) : null}
      {error ? (
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-error, #f85149)' }}>连接异常，自动重试中</span>
      ) : null}
    </div>
  )
}

function compassSvg(size = 14) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M15.5 8.5 13.4 13.4 8.5 15.5l2.1-4.9z" fill="currentColor" stroke="none" />
    </svg>
  )
}

function EmptyState() {
  return (
    <div
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        gap: 6, padding: '44px 16px', textAlign: 'center',
        border: '1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent))',
        borderRadius: 12,
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 3%, transparent)',
      }}
    >
      <span
        aria-hidden
        style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 44, height: 44, borderRadius: '50%',
          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #1f6feb) 10%, transparent)',
          color: 'var(--dsw-alias-state-business-primary, #1f6feb)',
          marginBottom: 4,
        }}
      >
        {compassSvg(22)}
      </span>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }}>
        还没有发起 DevFlow 需求
      </div>
      <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, #57606a)', lineHeight: 1.5 }}>
        发起后，这里会实时显示 agent 编队与阶段进度
      </div>
    </div>
  )
}

function EmptyRow() {
  return <EmptyState />
}

/**
 * Right-sidebar tab body: hard-bound to the current session. Without a
 * sessionId (uiSession unavailable) it fails closed — no poll, no other
 * sessions' teams — and shows the same friendly empty state.
 */
export function DevflowPanel({ sessionId }) {
  const bound = Boolean(sessionId)
  const { teams: ledgerOrder, source, error } = useDevflowState(bound ? sessionId : null)
  // Same newest-first ordering as the floating badge, so both surfaces agree.
  const teams = useMemo(() => sortTeamsForBadge(ledgerOrder), [ledgerOrder])
  return (
    <div
      data-plugin-devflow-panel
      style={{
        padding: '4px 2px',
        width: '100%',
        minHeight: 0,
        height: '100%',
        maxHeight: '100%',
        overflowY: 'auto',
        overflowX: 'hidden',
        scrollbarWidth: 'thin',
      }}
    >
      <HeaderRow source={source} error={error} />
      {!bound || teams.length === 0 ? (
        <EmptyRow />
      ) : (
        // Collapsible like the badge's other-session cards: finished or idle
        // teams fold to their header, anything still running stays open. The
        // current session's team never auto-folds — the sidebar exists to
        // show what this session is doing right now, even before dispatch.
        teams.map(team => {
          const stages = Array.isArray(team.stages) ? team.stages : []
          const running = stages.some(stage => ['starting', 'running', 'uncertain'].includes(stage.status))
          return <TeamCard key={team.rootTaskId} team={team} isCurrent collapsible={!running} />
        })
      )}
    </div>
  )
}

/**
 * Drag-to-move support for the collapsed badge (agent-teams
 * ActivityPanel drag pattern, minimized): pointer events on the pill
 * update a viewport-anchored {top,right} position; a click that never
 * moves still toggles the panel. Position persists per browser via
 * localStorage so the badge stays where the operator parked it.
 */
const BADGE_POS_KEY = 'dsh-ics-devflow/badge-pos'

function readStoredBadgePos() {
  try {
    const raw = window.localStorage.getItem(BADGE_POS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (typeof parsed?.top === 'number' && typeof parsed?.right === 'number') return parsed
  } catch { /* absent or corrupt falls back to the default corner */ }
  return null
}

function clampBadgePos(pos, bounds) {
  const height = 34
  const width = 120
  return {
    top: Math.min(Math.max(8, pos.top), Math.max(8, bounds.height - height - 8)),
    right: Math.min(Math.max(8, pos.right), Math.max(8, bounds.width - width - 8)),
  }
}

function useBadgePosition(toggleOpen) {
  const [pos, setPos] = useState(() => readStoredBadgePos() ?? { top: 64, right: 18 })
  const dragRef = useRef(null)

  const onPointerDown = event => {
    // Left button only; ignore clicks on the expanded panel body.
    if (event.button !== 0) return
    const start = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      top: pos.top,
      right: pos.right,
      bounds: { width: window.innerWidth, height: window.innerHeight },
      moved: false,
    }
    dragRef.current = start
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = event => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.pointerX
    const dy = event.clientY - drag.pointerY
    if (!drag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
    drag.moved = true
    // Pointer-down delta maps 1:1 to the viewport anchor: down/right
    // increases `top`, right decreases the `right` inset.
    setPos(clampBadgePos({ top: drag.top + dy, right: drag.right - dx }, drag.bounds))
  }

  const onPointerUp = event => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    if (!drag.moved) {
      toggleOpen()
      return
    }
    try {
      window.localStorage.setItem(BADGE_POS_KEY, JSON.stringify(pos))
    } catch { /* persistence is best-effort */ }
  }

  return { pos, onPointerDown, onPointerMove, onPointerUp }
}

/**
 * `shell.overlay` collapsed badge: a self-positioned, drag-to-move
 * floater like agent-teams' badge. Polls without a session filter, so it
 * shows every team; the current session's teams sort first (labeled
 * 「当前」, expanded) and other sessions' teams collapse to a header
 * row until clicked. Position persists across reloads.
 */
export function DevflowBadge({ sessionId }) {
  const { teams: allTeams, source, error } = useDevflowState(undefined)
  const [open, setOpen] = useState(false)
  // Teams hidden by an archive click this session; the next successful poll
  // is authoritative, this only keeps the row from flickering back.
  const [archivedIds, setArchivedIds] = useState(() => new Set())
  const [archiving, setArchiving] = useState(null)
  const openRef = useRef(null)
  openRef.current = setOpen
  const toggle = useCallback(() => setOpen(v => !v), [])
  const { pos, onPointerDown, onPointerMove, onPointerUp } = useBadgePosition(toggle)
  const teams = useMemo(() => sortTeamsForBadge(allTeams)
    .filter(team => !archivedIds.has(team.rootTaskId)), [allTeams, archivedIds])

  const archiveTeam = useCallback(async rootTaskId => {
    setArchivedIds(current => new Set(current).add(rootTaskId))
    setArchiving(rootTaskId)
    try {
      const response = await fetch('/plugins/dsh-ics-devflow/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rootTaskId }),
      })
      if (!response.ok) throw new Error(`archive failed: ${response.status}`)
    } catch {
      // Failed server-side: let the row come back on the next poll instead of
      // pretending the team is gone.
      setArchivedIds(current => {
        const next = new Set(current)
        next.delete(rootTaskId)
        return next
      })
    } finally {
      setArchiving(current => (current === rootTaskId ? null : current))
    }
  }, [])

  return (
    <div
      data-plugin-devflow-panel
      style={{
        position: 'absolute',
        top: pos.top,
        right: pos.right,
        zIndex: 20,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        // The host overlay layer is pointer-events:none and only re-enables
        // its direct children — this wrapper. Its box can exceed the visible
        // content (popover capped at 70vh), which would wall off clicks on
        // the chat input below. Keep the wrapper click-transparent and
        // re-enable events only on the two visible surfaces.
        pointerEvents: 'none',
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        title="拖拽移动位置，点击展开"
        style={{
          pointerEvents: 'auto',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 7,
          height: 34,
          padding: '0 12px',
          borderRadius: 999,
          border: '1px solid var(--dsw-alias-border-l2, #eaeef2)',
          background: 'color-mix(in srgb, var(--dsw-alias-bg-module-platform, #16181d) 85%, transparent)',
          backdropFilter: 'blur(20px) saturate(1.4)',
          WebkitBackdropFilter: 'blur(20px) saturate(1.4)',
          color: 'var(--dsw-alias-label-secondary, #57606a)',
          font: 'inherit',
          fontSize: 12,
          fontWeight: 600,
          cursor: 'grab',
          touchAction: 'none',
          userSelect: 'none',
          boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
        }}
      >
        <span aria-hidden>🧭</span>
        <span>DevFlow{teams.length > 0 ? ` · ${teams.length}` : ''}</span>
      </button>
      {!open ? null : (
        <div
          style={{
            marginTop: 8,
            pointerEvents: 'auto',
            width: 460,
            maxWidth: 'min(560px, 86vw)',
            maxHeight: 'min(70vh, 560px)',
            overflowY: 'auto',
            overflowX: 'hidden',
            scrollbarWidth: 'thin',
            padding: '10px 12px',
            borderRadius: 12,
            border: '1px solid var(--dsw-alias-border-l2, #eaeef2)',
            // Frosted glass: near-opaque tint + heavy backdrop blur so the
            // wallpaper reads as a soft glow, not legible text.
            background: 'color-mix(in srgb, var(--dsw-alias-bg-module-platform, #16181d) 88%, transparent)',
            backdropFilter: 'blur(28px) saturate(1.5)',
            WebkitBackdropFilter: 'blur(28px) saturate(1.5)',
            boxShadow: '0 12px 40px rgba(0,0,0,0.35)',
          }}
        >
          <HeaderRow source={source} error={error} />
          {teams.length === 0 ? (
            <EmptyRow />
          ) : (
            teams.map(team => (
              <TeamCard
                key={team.rootTaskId}
                team={team}
                isCurrent={Boolean(sessionId) && team.ownerSessionId === sessionId}
                collapsible={Boolean(sessionId) && team.ownerSessionId !== sessionId}
                onArchive={team.rootTaskId === archiving ? undefined : archiveTeam}
              />
            ))
          )}
        </div>
      )}
    </div>
  )
}
