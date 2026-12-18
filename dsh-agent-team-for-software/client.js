/**
 * Browser half of dsh-agent-team-for-software: a floating team monitor for the
 * Session page. It reads the existing Session projections and live status
 * table; it never calls the Host directly and never imports another Client
 * package beyond the baseline React runtime.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-team-for-software',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'team-monitor'
    const EMPTY_OBJECT = Object.freeze({})
    const EMPTY_STATUSES = new Map()
    const ROLE_LABELS = {
      implementer: 'role.implementer',
      tester: 'role.tester',
      reviewer: 'role.reviewer',
    }

    const zh = {
      title: '团队运行状态',
      'header.count': '{running} / {total} 运行中',
      pill: '团队 {running}/{total}',
      'pill.aria': '展开团队运行状态浮窗，{running}/{total} 个 Agent 运行中',
      collapse: '收起团队状态',
      expand: '展开团队状态',
      'panel.aria': '团队运行状态：主 Agent 与成员 Agent 的实时状态',
      leadBadge: '主',
      lead: '主 Agent',
      'role.implementer': '实现者',
      'role.tester': '测试者',
      'role.reviewer': '评审者',
      'role.member': '成员',
      'status.running': '运行中',
      'status.done': '已完成',
      'status.idle': '空闲',
      'status.inactive': '未运行',
      'status.waiting': '等待交互',
      'status.external': '外部',
      tokens: '{value} tok',
      empty: '暂无团队成员。',
      'task.fallback': '未命名任务',
      'title.fallback': '主 Agent',
    }

    const en = {
      title: 'Team status',
      'header.count': '{running} / {total} running',
      pill: 'Team {running}/{total}',
      'pill.aria': 'Open team status. {running} of {total} agents running.',
      collapse: 'Collapse team status',
      expand: 'Expand team status',
      'panel.aria': 'Team status: live state of the Lead and member agents',
      leadBadge: 'Lead',
      lead: 'Lead agent',
      'role.implementer': 'Implementer',
      'role.tester': 'Tester',
      'role.reviewer': 'Reviewer',
      'role.member': 'Member',
      'status.running': 'Running',
      'status.done': 'Completed',
      'status.idle': 'Idle',
      'status.inactive': 'Inactive',
      'status.waiting': 'Waiting',
      'status.external': 'External',
      tokens: '{value} tok',
      empty: 'No team members yet.',
      'task.fallback': 'Untitled task',
      'title.fallback': 'Lead agent',
    }

    const CSS = `
.dsh-tm-panel,
.dsh-tm-pill {
  --dsh-tm-shadow: var(--dsw-elevation-panel, 0 12px 32px color-mix(in srgb, var(--dsw-alias-state-idle-primary) 34%, transparent));
  position: fixed;
  top: 72px;
  right: 16px;
  z-index: 65;
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsh-tm-shadow);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
  font-family: inherit;
}
.dsh-tm-panel {
  display: flex;
  flex-direction: column;
  width: min(332px, calc(100vw - 24px));
  max-height: min(58vh, 480px);
  border-radius: 14px;
  overflow: hidden;
  font-size: 13px;
  line-height: 1.4;
}
.dsh-tm-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 11px;
  border-radius: 999px;
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
}
.dsh-tm-pill:hover {
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-tm-pill-text {
  font-weight: 600;
  white-space: nowrap;
}
.dsh-tm-pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-state-idle-primary);
}
.dsh-tm-pill-dot--running {
  background: var(--dsw-alias-brand-primary);
}
.dsh-tm-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  padding: 10px 8px 9px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dsh-tm-head-icon {
  display: inline-flex;
  flex: none;
  color: var(--dsw-alias-brand-primary);
}
.dsh-tm-head-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}
.dsh-tm-count {
  flex: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.dsh-tm-toggle {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  cursor: pointer;
}
.dsh-tm-toggle:hover {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
}
.dsh-tm-body {
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px 0 4px;
}
.dsh-tm-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
}
.dsh-tm-row + .dsh-tm-row {
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-tm-row--lead {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, transparent);
}
.dsh-tm-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
}
.dsh-tm-dot--running {
  background: var(--dsw-alias-brand-primary);
  animation: dsh-tm-pulse 1.6s ease-in-out infinite;
}
.dsh-tm-dot--done {
  background: var(--dsw-alias-state-success-primary);
}
.dsh-tm-dot--waiting {
  background: var(--dsw-alias-state-warn-primary);
}
.dsh-tm-dot--idle,
.dsh-tm-dot--external {
  background: var(--dsw-alias-state-idle-primary);
}
.dsh-tm-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-tm-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-tm-role {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
}
.dsh-tm-role--lead,
.dsh-tm-role--implementer {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
}
.dsh-tm-role--tester {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}
.dsh-tm-role--reviewer {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
}
.dsh-tm-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}
.dsh-tm-meta {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-tm-status {
  flex: none;
  margin-top: 1px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.dsh-tm-status--running {
  color: var(--dsw-alias-brand-primary);
}
.dsh-tm-status--done {
  color: var(--dsw-alias-state-success-primary);
}
.dsh-tm-status--waiting {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-tm-status--idle,
.dsh-tm-status--external {
  color: var(--dsw-alias-label-secondary);
}
.dsh-tm-empty {
  padding: 10px 12px 12px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.dsh-tm-toggle:focus-visible,
.dsh-tm-pill:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
@keyframes dsh-tm-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@media (max-width: 720px) {
  .dsh-tm-panel,
  .dsh-tm-pill {
    top: 58px;
    right: 8px;
  }
  .dsh-tm-panel {
    width: min(332px, calc(100vw - 16px));
    max-height: min(64vh, 480px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-tm-dot--running {
    animation: none;
  }
}
`

    function interpolate(template, vars) {
      if (typeof template !== 'string') return String(template ?? '')
      return template.replace(/\{(\w+)\}/g, (match, key) => (
        vars !== undefined && Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
      ))
    }

    function parseMemberLabel(label) {
      if (typeof label !== 'string' || label.length === 0) return { role: undefined, task: '' }
      const cut = label.indexOf(':')
      if (cut > 0) {
        const role = label.slice(0, cut)
        if (Object.prototype.hasOwnProperty.call(ROLE_LABELS, role)) {
          return { role, task: label.slice(cut + 1) }
        }
      }
      return { role: undefined, task: label }
    }

    function totalTokens(usage) {
      if (usage === null || typeof usage !== 'object') return undefined
      const fields = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
      let total = 0
      let found = false
      for (const field of fields) {
        if (Number.isFinite(usage[field])) {
          total += Math.max(0, usage[field])
          found = true
        }
      }
      return found ? total : undefined
    }

    function formatCompactNumber(value) {
      if (!Number.isFinite(value) || value < 0) return ''
      if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
      if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
      return String(Math.round(value))
    }

    function formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return ''
      const seconds = Math.max(0, Math.floor(ms / 1_000))
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes}m ${seconds % 60}s`
      return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    }

    function deriveAgentState({ running, pending, external, completed }) {
      if (external === true) return 'external'
      if (running === true) return 'running'
      if (pending === true) return 'waiting'
      if (completed === true) return 'done'
      return 'idle'
    }

    /**
     * Derive the monitor rows from data already held by the Client. The root
     * Session is the Lead; direct catalog entries are its team members. No
     * network or Host call is involved.
     * @param {object} input
     */
    function buildTeamView(input) {
      const {
        sessionId,
        projectionsBySession,
        summaries,
        statuses,
        now,
      } = input
      const projections = projectionsBySession ?? {}
      const summaryMap = summaries ?? {}
      const statusOf = (id) => (statuses !== null && typeof statuses === 'object' && typeof statuses.get === 'function'
        ? statuses.get(id)
        : undefined)

      const catalog = projections[sessionId]?.values?.subagentCatalog
      const entries = Array.isArray(catalog)
        ? catalog.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
        : []

      const rootSummary = summaryMap[sessionId]
      const rootLive = statusOf(sessionId)
      const rootRunning = (rootLive?.running ?? rootSummary?.running) === true
      const rootPending = rootLive?.pendingInteraction !== undefined && rootLive?.pendingInteraction !== null
      const rootState = deriveAgentState({
        running: rootRunning,
        pending: rootPending,
        external: false,
        completed: false,
      })
      const rootTokens = totalTokens(rootSummary?.projectionValues?.tokenUsage)
      const rootTitle = typeof rootSummary?.displayTitle === 'string' && rootSummary.displayTitle.length > 0
        ? rootSummary.displayTitle
        : typeof rootSummary?.title === 'string' ? rootSummary.title : ''

      const members = entries.map((entry) => {
        const summary = summaryMap[entry.id]
        const live = statusOf(entry.id)
        const external = entry.mode === 'external'
        const running = !external && ((live?.running ?? summary?.running) === true)
        const pending = live?.pendingInteraction !== undefined && live?.pendingInteraction !== null
        const timing = summary?.projectionValues?.subagentTiming
        const completed = !external && timing?.lastTurnCompleted === true
        const state = deriveAgentState({ running, pending, external, completed })
        const parsed = parseMemberLabel(entry.label)
        const name = typeof entry.name === 'string' && entry.name.length > 0
          ? entry.name
          : entry.id.slice(0, 8)
        const task = parsed.task || name
        const since = running
          ? Number.isFinite(timing?.active?.since)
            ? timing.active.since
            : Number.isFinite(entry.createdAt) ? entry.createdAt : undefined
          : undefined
        const durationMs = since === undefined || !Number.isFinite(now)
          ? undefined
          : Math.max(0, now - since)
        return {
          id: entry.id,
          name,
          task,
          role: parsed.role,
          roleKey: parsed.role === undefined ? 'role.member' : ROLE_LABELS[parsed.role],
          state,
          running,
          tokens: totalTokens(summary?.projectionValues?.tokenUsage),
          durationMs,
          mode: entry.mode,
        }
      })

      const runningCount = (rootRunning ? 1 : 0) + members.filter(member => member.running).length
      const total = 1 + members.length
      const visible = rootRunning || rootPending || members.length > 0
      return {
        visible,
        total,
        runningCount,
        root: {
          title: rootTitle,
          state: rootState,
          running: rootRunning,
          pending: rootPending,
          tokens: rootTokens,
        },
        members,
      }
    }

    function TeamGlyph({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': true,
        focusable: false,
      },
      h('path', {
        d: 'M12 8.3V11.2M12 11.2L6.8 13.9M12 11.2L17.2 13.9M6.8 13.9H17.2',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('circle', { cx: 12, cy: 6.5, r: 3.2, fill: 'currentColor' }),
      h('circle', { cx: 6.2, cy: 17, r: 3.2, fill: 'currentColor', opacity: 0.82 }),
      h('circle', { cx: 17.8, cy: 17, r: 3.2, fill: 'currentColor', opacity: 0.82 }))
    }

    function ChevronGlyph({ up = false, size = 14 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        focusable: false,
      }, h('path', {
        d: up ? 'M3.5 9.5L8 5l4.5 4.5' : 'M3.5 6.5L8 11l4.5-4.5',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    function StatusDot({ state }) {
      return h('span', {
        className: `dsh-tm-dot dsh-tm-dot--${state}`,
        'aria-hidden': true,
      })
    }

    function TeamMonitor(props) {
      const {
        sessionId,
        useSessions,
        useSessionStatus,
        useSessionRetainInfo,
        useDocumentPortal,
        t,
      } = props
      const Portal = useDocumentPortal()
      const projectionsBySession = useSessions(state => state?.projectionsBySession ?? EMPTY_OBJECT)
      const summaries = useSessions(state => state?.byId ?? EMPTY_OBJECT)
      const statuses = useSessionStatus(state => state ?? EMPTY_STATUSES)
      const isMainView = useSessionRetainInfo(info => (info?.retainedBy?.mainView ?? 0) > 0)
      const [collapsed, setCollapsed] = useState(false)
      const [now, setNow] = useState(() => Date.now())
      const pillRef = useRef(null)
      const toggleRef = useRef(null)
      const focusAfterExpand = useRef(false)

      useEffect(() => {
        setCollapsed(false)
      }, [sessionId])
      useEffect(() => {
        if (collapsed) {
          pillRef.current?.focus()
          return
        }
        if (focusAfterExpand.current) {
          focusAfterExpand.current = false
          toggleRef.current?.focus()
        }
      }, [collapsed])

      const view = buildTeamView({
        sessionId,
        projectionsBySession,
        summaries,
        statuses,
        now,
      })
      const hasRunningMember = view.members.some(member => member.running)
      useEffect(() => {
        if (!hasRunningMember) return undefined
        setNow(Date.now())
        const timer = setInterval(() => { setNow(Date.now()) }, 1_000)
        return () => { clearInterval(timer) }
      }, [hasRunningMember])

      if (!isMainView || !view.visible) return null

      const tr = (key, vars) => {
        if (typeof t === 'function') {
          try {
            const value = t(key, vars)
            if (typeof value === 'string' && value.length > 0 && value !== key) return value
          } catch {
            // Fall through to the bundled English fallback.
          }
        }
        return interpolate(en[key] ?? zh[key] ?? key, vars)
      }

      const style = h('style', { key: 'team-monitor-style' }, CSS)
      const runningText = tr('header.count', { running: view.runningCount, total: view.total })

      if (collapsed) {
        return h(Portal, null,
          style,
          h('button', {
            type: 'button',
            className: 'dsh-tm-pill',
            ref: pillRef,
            onClick: () => {
              focusAfterExpand.current = true
              setCollapsed(false)
            },
            'aria-expanded': false,
            'aria-controls': 'dsh-team-monitor-panel',
            'aria-label': tr('pill.aria', { running: view.runningCount, total: view.total }),
            title: tr('expand'),
            'data-dsh-team-monitor': 'pill',
          },
          h(TeamGlyph, { size: 16 }),
          h('span', {
            className: `dsh-tm-pill-dot ${view.runningCount > 0 ? 'dsh-tm-pill-dot--running' : ''}`,
            'aria-hidden': true,
          }),
          h('span', { className: 'dsh-tm-pill-text' }, tr('pill', { running: view.runningCount, total: view.total })),
          h(ChevronGlyph, { up: false, size: 14 })))
      }

      const rootTitle = view.root.title || tr('title.fallback')
      const rootMeta = [tr('lead')]
      if (view.root.tokens !== undefined) {
        rootMeta.push(tr('tokens', { value: formatCompactNumber(view.root.tokens) }))
      }
      const rootRow = h('div', {
        className: 'dsh-tm-row dsh-tm-row--lead',
        'data-dsh-team-monitor': 'lead',
        'data-agent-id': sessionId,
      },
      h(StatusDot, { state: view.root.state }),
      h('div', { className: 'dsh-tm-main' },
        h('div', { className: 'dsh-tm-line' },
          h('span', { className: 'dsh-tm-role dsh-tm-role--lead' }, tr('leadBadge')),
          h('span', { className: 'dsh-tm-title', title: rootTitle }, rootTitle)),
        h('div', { className: 'dsh-tm-meta' }, rootMeta.join(' · '))),
      h('span', {
        className: `dsh-tm-status dsh-tm-status--${view.root.state}`,
      }, tr(`status.${view.root.state}`)))

      const memberRows = view.members.map((member) => {
        const meta = []
        if (member.name) meta.push(member.name)
        if (member.tokens !== undefined) {
          meta.push(tr('tokens', { value: formatCompactNumber(member.tokens) }))
        }
        if (member.durationMs !== undefined) meta.push(formatDuration(member.durationMs))
        const roleClass = member.role ?? 'member'
        const taskTitle = member.task || tr('task.fallback')
        return h('div', {
          key: member.id,
          className: 'dsh-tm-row',
          'data-dsh-team-monitor': 'member',
          'data-agent-id': member.id,
          'data-agent-role': member.role ?? 'member',
        },
        h(StatusDot, { state: member.state }),
        h('div', { className: 'dsh-tm-main' },
          h('div', { className: 'dsh-tm-line' },
            h('span', { className: `dsh-tm-role dsh-tm-role--${roleClass}` }, tr(member.roleKey)),
            h('span', { className: 'dsh-tm-title', title: taskTitle }, taskTitle)),
          meta.length > 0 ? h('div', { className: 'dsh-tm-meta', title: meta.join(' · ') }, meta.join(' · ')) : null),
        h('span', {
          className: `dsh-tm-status dsh-tm-status--${member.state}`,
        }, tr(member.state === 'idle' ? 'status.inactive' : `status.${member.state}`)))
      })

      return h(Portal, null,
        style,
        h('aside', {
          id: 'dsh-team-monitor-panel',
          className: 'dsh-tm-panel',
          role: 'region',
          'aria-label': tr('panel.aria'),
          'data-dsh-team-monitor': 'panel',
        },
        h('div', { className: 'dsh-tm-head' },
          h('span', { className: 'dsh-tm-head-icon' }, h(TeamGlyph, { size: 16 })),
          h('span', { className: 'dsh-tm-head-title' }, tr('title')),
          h('span', { className: 'dsh-tm-count', 'aria-live': 'polite' }, runningText),
          h('button', {
            type: 'button',
            className: 'dsh-tm-toggle',
            ref: toggleRef,
            onClick: () => { setCollapsed(true) },
            'aria-expanded': true,
            'aria-controls': 'dsh-team-monitor-panel',
            'aria-label': tr('collapse'),
            title: tr('collapse'),
          }, h(ChevronGlyph, { up: true, size: 14 }))),
        h('div', { className: 'dsh-tm-body' },
          rootRow,
          view.members.length > 0
            ? memberRows
            : h('div', { className: 'dsh-tm-empty' }, tr('empty')))))
    }

    return {
      inject: ['slots', 'locale', 'uiSession', 'uiSession.sessionStatus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'team-monitor: dictionaries')
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'team-monitor',
          order: 20,
          locale: NS,
        }, TeamMonitor))
      },
      // Pure model functions exposed for the Node-side contract tests; the
      // Client loader ignores additional module exports.
      model: {
        parseMemberLabel,
        totalTokens,
        formatCompactNumber,
        formatDuration,
        deriveAgentState,
        buildTeamView,
      },
    }
  },
})
