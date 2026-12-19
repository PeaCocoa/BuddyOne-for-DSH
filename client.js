// Client (browser) half — the original DSH Web / Desktop native UI.
//
// DSH renders plugin UI in the browser, not in the Host process. This file is
// registered through window.__ModuleLoader__ and mounts a sidebar entry plus a
// full "BuddyOne" page through the host's slot system. It follows the host's
// hard rules: the factory is side-effect free, id equals the package name,
// only `react` is required from the browser module table (never a
// @deepseek-ai/dsh-client-* package), styling uses --dsw-alias-* tokens, and
// all copies are bilingual.
//
// Data comes from the local OpenAI-compatible gateway's key-free /ui/snapshot
// and /ui/action endpoints (loopback + origin gated) — the browser cannot
// safely hold the shared API key, so the snapshot never contains it.

;(function () {
  const PKG = 'dsh-workbuddy-bridge-go'
  const DEFAULT_GATEWAY = 'http://127.0.0.1:37321'

  function gatewayBase() {
    try {
      const override = window.localStorage && window.localStorage.getItem('wb-bridge-gateway')
      return (override && override.replace(/\/$/, '')) || DEFAULT_GATEWAY
    } catch {
      return DEFAULT_GATEWAY
    }
  }

  function isZh() {
    try {
      return String(navigator.language || 'zh').toLowerCase().startsWith('zh')
    } catch {
      return true
    }
  }

  window.__ModuleLoader__.load({
    id: PKG,
    factory(require) {
      const React = require('react')
      const { useState, useEffect, useCallback } = React
      const h = React.createElement
      const zh = isZh()

      const T = {
        title: zh ? 'BuddyOne' : 'BuddyOne',
        subtitle: zh ? 'WorkBuddy 模型与积分' : 'WorkBuddy models & credits',
        signedOut: zh ? '未登录' : 'signed out',
        endpoint: zh ? '接口' : 'Endpoint',
        account: zh ? '账号' : 'Account',
        models: zh ? '模型数' : 'Models',
        credits: zh ? '剩余积分' : 'Credits',
        guard: zh ? '积分守护' : 'Credit guard',
        normal: zh ? '正常' : 'ok',
        checkin: zh ? '签到' : 'Check-in',
        checkinToday: zh ? '今日签到' : 'Check-in today',
        done: zh ? '已签到' : 'done',
        notYet: zh ? '未签到' : 'not yet',
        streak: zh ? '连续签到' : 'Streak',
        days: zh ? '天' : 'days',
        todayCredit: zh ? '今日积分' : 'Today credit',
        notActive: zh ? '当前未开放' : 'not active',
        perMillion: zh ? '各模型每百万 Token 消耗' : 'Cost per million tokens by model',
        recent: zh ? '最近对话消耗' : 'Recent chats',
        perMillionUnit: zh ? '积分/百万Token' : 'cr/MTok',
        times: zh ? '次' : 'req',
        tokens: zh ? 'token' : 'tok',
        credit: zh ? '积分' : 'cr',
        notCounted: zh ? '未计' : 'n/a',
        noUsage: zh
          ? '还没有用量记录。完成一次对话后，这里会显示各模型的每百万 Token 积分消耗。'
          : 'No usage yet. After one chat, per-model cost per million tokens appears here.',
        signIn: zh ? '扫码登录' : 'Sign in',
        signInTip: zh ? '在新窗口扫码登录 WorkBuddy' : 'Scan to sign in to WorkBuddy (new window)',
        checkinBtn: zh ? '签到领积分' : 'Check in',
        copyConfig: zh ? '复制地址+Key' : 'Copy URL+Key',
        copyKey: zh ? '仅复制 Key' : 'Copy key',
        refresh: zh ? '刷新' : 'Refresh',
        switchSite: zh ? '切换站点' : 'Switch site',
        copied: zh ? '已复制' : 'Copied',
        copyFail: zh ? '复制失败，请手动复制' : 'Copy failed, please copy manually',
        loadFail: zh ? '无法连接本地网关，请确认插件网关已启动。' : 'Cannot reach the local gateway. Is the bridge running?',
        guardOn: zh ? '已开启' : 'on',
        guardOff: zh ? '已关闭' : 'off',
        block: zh ? '已拦截' : 'blocked',
        warn: zh ? '预警' : 'warn',
        site: zh ? '站点' : 'Site',
        cn: zh ? '国内版' : 'China',
        global: zh ? '国际版' : 'Global',
      }

      async function api(path, options) {
        const res = await fetch(gatewayBase() + path, options)
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      }

      async function snapshot() {
        return api('/ui/snapshot')
      }

      async function action(name) {
        return api('/ui/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: name }),
        })
      }

      function copyText(text, setToast) {
        const done = () => setToast(T.copied)
        const fail = () => setToast(T.copyFail)
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, fail)
          } else {
            fail()
          }
        } catch {
          fail()
        }
      }

      // --- small presentational pieces ------------------------------------

      function Row(props) {
        return h(
          'div',
          {
            style: {
              display: 'flex',
              justifyContent: 'space-between',
              gap: '12px',
              padding: '6px 0',
              borderBottom: '1px solid var(--dsw-alias-line-tertiary, rgba(128,128,128,0.18))',
              color: 'var(--dsw-alias-text-primary, inherit)',
            },
          },
          h('span', { style: { opacity: '0.7' } }, props.label),
          h('span', { style: { textAlign: 'right', wordBreak: 'break-all' } }, props.value),
        )
      }

      function SectionTitle(props) {
        return h(
          'div',
          {
            style: {
              margin: '18px 0 8px',
              fontSize: '0.9em',
              fontWeight: 600,
              color: 'var(--dsw-alias-text-secondary, inherit)',
            },
          },
          props.children,
        )
      }

      function Btn(props) {
        return h(
          'button',
          {
            onClick: props.onClick,
            style: {
              padding: '8px 12px',
              borderRadius: 'var(--dsw-alias-radius-sm, 8px)',
              border: '1px solid var(--dsw-alias-line-secondary, rgba(128,128,128,0.3))',
              background: 'var(--dsw-alias-bg-tertiary, transparent)',
              color: 'var(--dsw-alias-text-primary, inherit)',
              cursor: 'pointer',
            },
          },
          props.children,
        )
      }

      function SideIcon(props) {
        const size = props && props.size ? props.size : 20
        return h(
          'span',
          {
            'aria-label': T.title,
            title: T.title,
            style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size },
          },
          '⚡',
        )
      }

      // --- the full page ---------------------------------------------------

      function Panel() {
        const [data, setData] = useState(null)
        const [error, setError] = useState('')
        const [toast, setToast] = useState('')
        const [busy, setBusy] = useState(false)

        const load = useCallback(async () => {
          try {
            const s = await snapshot()
            setData(s)
            setError('')
          } catch (e) {
            setError(T.loadFail)
          }
        }, [])

        useEffect(() => {
          load()
          const timer = setInterval(load, 5000)
          return () => clearInterval(timer)
        }, [load])

        useEffect(() => {
          if (!toast) return
          const t = setTimeout(() => setToast(''), 2000)
          return () => clearTimeout(t)
        }, [toast])

        async function run(name) {
          if (busy) return
          setBusy(true)
          try {
            const result = await action(name)
            if (name === 'copy-config' || name === 'copy-key') {
              copyText(result && result.text ? result.text : '', setToast)
            } else if (result && result.authUrl) {
              window.open(result.authUrl, '_blank', 'noopener')
            } else if (result && result.ok === false && result.error) {
              setToast(String(result.error).slice(0, 40))
            }
            await load()
          } catch (e) {
            setToast(String(e && e.message ? e.message : e).slice(0, 40))
          } finally {
            setBusy(false)
          }
        }

        function signIn() {
          // Reuse the gateway's own login page: it shows the QR and polls in
          // the background, so navigating away never cancels the scan.
          try {
            window.open(gatewayBase() + '/admin/login', '_blank', 'noopener')
          } catch {
            run('login')
          }
        }

        if (error) {
          return h('div', { style: { padding: '16px', color: 'var(--dsw-alias-text-danger, #e00)' } }, error)
        }
        if (!data) {
          return h('div', { style: { padding: '16px', opacity: 0.7 } }, '…')
        }

        const children = []
        children.push(
          h(
            'div',
            { style: { fontSize: '1.15em', fontWeight: 700, marginBottom: '2px' } },
            T.title,
          ),
        )
        children.push(
          h('div', { style: { opacity: 0.65, fontSize: '0.85em', marginBottom: '12px' } }, T.subtitle),
        )

        children.push(
          h(Row, { label: T.account, value: data.signedIn ? data.account || T.title : T.signedOut }),
          h(Row, { label: T.site, value: data.realm === 'global' ? T.global : T.cn }),
          h(Row, { label: T.models, value: String(data.models) }),
          h(Row, { label: T.endpoint, value: data.endpoint }),
        )

        if (data.credits !== undefined && data.credits !== null) {
          let creditValue = String(data.credits)
          if (typeof data.creditUsage === 'number') {
            creditValue += ' / ' + (data.creditLimit ?? '?') + ' (' + Math.round(data.creditUsage * 100) + '%)'
          }
          children.push(h(Row, { label: T.credits, value: creditValue }))
          const g = data.creditGuard
          const guardText = g === 'off' ? T.guardOff : g === 'block' ? T.block : g === 'warn' ? T.warn : T.normal
          children.push(h(Row, { label: T.guard, value: guardText }))
        }
        if (data.guardReason) {
          children.push(
            h(
              'div',
              {
                style: {
                  margin: '8px 0',
                  padding: '8px 10px',
                  borderRadius: 'var(--dsw-alias-radius-sm, 8px)',
                  background: data.creditGuard === 'block'
                    ? 'var(--dsw-alias-bg-danger-subtle, rgba(220,0,0,0.1))'
                    : 'var(--dsw-alias-bg-warn-subtle, rgba(200,150,0,0.12))',
                },
              },
              data.guardReason,
            ),
          )
        }

        const ci = data.checkin
        if (ci) {
          children.push(h(SectionTitle, null, T.checkin))
          if (!ci.active) {
            children.push(h(Row, { label: T.checkin, value: T.notActive }))
          } else {
            children.push(
              h(Row, { label: T.checkinToday, value: ci.todayCheckedIn ? T.done : T.notYet }),
              h(Row, { label: T.streak, value: ci.streakDays + ' ' + T.days }),
              h(Row, { label: T.todayCredit, value: '+' + ci.todayCredit }),
            )
          }
        }

        const usage = data.usage || {}
        const byModel = Array.isArray(usage.byModel) ? usage.byModel.filter((m) => m.creditsPerMillion !== null) : []
        children.push(h(SectionTitle, null, T.perMillion))
        if (byModel.length) {
          byModel.forEach((m) => {
            children.push(
              h(Row, {
                label: m.model,
                value: m.creditsPerMillion + ' ' + T.perMillionUnit + ' · ' + m.requests + ' ' + T.times,
              }),
            )
          })
        } else {
          children.push(h('div', { style: { opacity: 0.7, fontSize: '0.85em' } }, T.noUsage))
        }

        const recent = Array.isArray(usage.recent) ? usage.recent : []
        if (recent.length) {
          children.push(h(SectionTitle, null, T.recent))
          recent.forEach((r) => {
            const when = new Date(r.at).toLocaleString()
            const credit = r.creditsUsed !== null && r.creditsUsed !== undefined ? String(r.creditsUsed) : T.notCounted
            children.push(
              h(Row, {
                label: when + ' · ' + (r.model || '?'),
                value: r.totalTokens + ' ' + T.tokens + ' · ' + credit + ' ' + T.credit,
              }),
            )
          })
        }

        children.push(
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '18px' } },
            h(Btn, { onClick: signIn }, T.signIn),
            h(Btn, { onClick: () => run('checkin') }, T.checkinBtn),
            h(Btn, { onClick: () => run('copy-config') }, T.copyConfig),
            h(Btn, { onClick: () => run('copy-key') }, T.copyKey),
            h(Btn, { onClick: () => run('refresh') }, T.refresh),
            h(Btn, { onClick: () => run('switch-site') }, T.switchSite),
          ),
        )
        if (toast) {
          children.push(h('div', { style: { marginTop: '10px', opacity: 0.8, fontSize: '0.85em' } }, toast))
        }

        return h('div', { style: { padding: '4px 2px 16px', maxWidth: '100%' } }, children)
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          // Sidebar entry (root list) + keyed page. The page key MUST equal the
          // entry id or clicking the entry cannot find its page.
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: PKG, order: 10, label: () => T.title },
              SideIcon,
            ),
          )
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PKG }, Panel),
          )
        },
      }
    },
  })
})()
