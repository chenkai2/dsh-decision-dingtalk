/**
 * Client half of @chenkai114/dsh-decision-dingtalk: the settings section.
 *
 * The page reads and writes through the plugin's own same-origin routes, so a
 * plain-JavaScript bundle needs no Remote namespace of its own.
 */
window.__ModuleLoader__.load({
  id: '@chenkai114/dsh-decision-dingtalk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/api/decision-dingtalk'

    const S = {
      page: { display: 'grid', gap: 18, color: 'var(--dsw-alias-label-primary)' },
      section: { display: 'grid', gap: 10 },
      title: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', margin: 0 },
      hint: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)', margin: 0 },
      row: { display: 'grid', gap: 6 },
      label: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: 13, borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      actions: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      button: {
        padding: '6px 12px', fontSize: 13, borderRadius: 6, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
      },
      primary: { borderColor: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)' },
      check: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 },
      state: { fontSize: 12, lineHeight: 1.5 },
      ok: { color: 'var(--dsw-alias-state-success-primary)' },
      bad: { color: 'var(--dsw-alias-state-error-primary)' },
      warn: { color: 'var(--dsw-alias-state-warn-primary)' },
      memberList: { display: 'grid', gap: 6, padding: '8px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)' },
      kv: { display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', fontSize: 12 },
      key: { color: 'var(--dsw-alias-label-secondary)' },
      value: { color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' },
    }

    /**
     * Describe a failed request so the reader can act on it.
     * @param {any} error Error carrying the HTTP status.
     * @returns {string} One sentence naming the cause and the fix.
     */
    function explain(error) {
      const status = error?.status
      const raw = String(error?.message ?? error)
      const origin = typeof location === 'undefined' ? '' : location.origin
      if (status === 403) {
        return `读取失败：HTTP 403 —— DSH 的 Host/Origin 校验没放行 ${origin}。`
          + '请用 http://127.0.0.1:3080 打开；或在 trustedHosts 里加上你在用的域名/IP'
          + '（新版在 connection 行，0.2.0 及以前在 web-runtime 行），也可以启动时加 --trusted-host <域名>。'
      }
      if (status === 401) {
        return '读取失败：HTTP 401 —— 这个页面没有登录态。用终端打印的带 token 地址重新打开一次 dsh web。'
      }
      if (status === 404) {
        return '读取失败：HTTP 404 —— 插件的路由没挂上。重启 dsh web 后再试；仍然 404 请把这条报错发我。'
      }
      return `读取失败：${raw}`
    }

    /** Fetch one route and read its JSON body. */
    async function call(path, init) {
      const response = await fetch(`${API}${path}`, {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        ...init,
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        const error = new Error(body.error ?? `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return body
    }

    /** One labelled form row. */
    function Row({ label, hint, children }) {
      return h('div', { style: S.row },
        h('label', { style: S.label }, label),
        children,
        hint === undefined ? null : h('p', { style: S.hint }, hint))
    }

    /** One checkbox row. */
    function Check({ label, checked, onChange }) {
      return h('label', { style: S.check },
        h('input', { type: 'checkbox', checked, onChange: event => onChange(event.target.checked) }),
        h('span', null, label))
    }

    /** The settings page. */
    function Panel() {
      const [status, setStatus] = React.useState(null)
      const [options, setOptions] = React.useState(null)
      const [probe, setProbe] = React.useState(null)
      const [members, setMembers] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        // The config read is in-process; the dws check shells out, so it arrives later.
        const next = await call('/config')
        setStatus(next)
        setForm({
          kind: next.config.target.kind,
          targetId: next.config.target.id,
          pushMode: next.config.push.mode,
          webhookUrl: next.config.push.webhookUrl,
          robotCode: next.config.push.robotCode,
          pollSeconds: next.config.read.pollSeconds,
          allowSenders: [...next.config.read.allowSenders],
          answerInChat: next.config.behavior.answerInChat,
          requireToken: next.config.behavior.requireToken,
          textQuestions: next.config.behavior.textQuestions,
          completionNotify: next.config.behavior.completionNotify,
          completionOnlyUnread: next.config.behavior.completionOnlyUnread,
          atOnDecision: next.config.behavior.atOnDecision,
          ignoreSessionIdPrefixes: next.config.behavior.ignoreSessionIdPrefixes,
          completionMinSeconds: next.config.behavior.completionMinSeconds,
          includeSubagents: next.config.behavior.includeSubagents,
        })
      }, [])

      React.useEffect(() => {
        load().catch(error => setNote({ ok: false, text: explain(error) }))
        call('/probe').then(setProbe).catch(error => setProbe({ error: String(error.message ?? error) }))
        call('/options').then(setOptions).catch(() => setOptions({ groups: [], bots: [] }))
      }, [load])

      React.useEffect(() => {
        if (form === null || form.targetId === '') return
        let live = true
        setMembers(null)
        call(`/members?group=${encodeURIComponent(form.targetId)}`)
          .then(next => { if (live) setMembers(next.users ?? []) })
          .catch(() => { if (live) setMembers([]) })
        return () => { live = false }
      }, [form?.targetId])

      if (form === null) {
        return h('div', { style: S.page },
          h('p', { style: { ...S.hint, ...(note === null ? {} : S.bad) } }, note === null ? '正在读取配置…' : note.text),
          note === null ? null : h('div', { style: S.actions },
            h('button', { style: S.button, onClick: () => {
              setNote(null)
              load().catch(error => setNote({ ok: false, text: explain(error) }))
            } }, '重试')),
          note === null ? null : h('p', { style: S.hint },
            note.help ?? '把这段报错发我即可。'))
      }

      const patch = field => value => setForm(current => ({ ...current, [field]: value }))
      const groups = options?.groups ?? []
      const bots = options?.bots ?? []
      const knownGroup = groups.some(group => group.id === form.targetId)

      const save = async () => {
        setBusy(true)
        setNote(null)
        try {
          await call('/config', {
            method: 'POST',
            body: JSON.stringify({
              enabled: true,
              target: { kind: form.kind, id: form.targetId },
              push: { mode: form.pushMode, robotCode: form.robotCode, webhookUrl: form.webhookUrl },
              read: {
                pollSeconds: Number(form.pollSeconds),
                allowSenders: form.allowSenders,
              },
              behavior: {
                answerInChat: form.answerInChat,
                requireToken: form.requireToken,
                textQuestions: form.textQuestions,
                completionNotify: form.completionNotify,
                completionOnlyUnread: form.completionOnlyUnread,
                atOnDecision: form.pushMode === 'dws' ? form.atOnDecision : false,
                ignoreSessionIdPrefixes: form.ignoreSessionIdPrefixes,
                completionMinSeconds: Number(form.completionMinSeconds),
                includeSubagents: form.includeSubagents,
              },
            }),
          })
          await load()
          setNote({ ok: true, text: '已保存。插件按新配置重载，下面显示的是生效值。' })
        } catch (error) {
          setNote({ ok: false, text: `保存失败：${String(error.message ?? error)}` })
        } finally {
          setBusy(false)
        }
      }

      const test = async () => {
        setBusy(true)
        setNote(null)
        try {
          const result = await call('/test', { method: 'POST', body: '{}' })
          setNote(result.ok
            ? { ok: true, text: '已发出，去群里看一眼。' }
            : { ok: false, text: `发送失败：${result.error ?? '未知原因'}` })
        } catch (error) {
          setNote({ ok: false, text: `发送失败：${String(error.message ?? error)}` })
        } finally {
          setBusy(false)
        }
      }

      const dws = probe?.dws
      return h('div', { style: S.page },

        h('div', { style: S.section },
          h('h3', { style: S.title }, '环境检查'),
          dws === undefined ? h('p', { style: S.hint }, probe?.error ? `检查失败：${probe.error}` : '正在检查 dws…') : null,
          dws === undefined ? null : h('div', { style: S.kv },
            h('span', { style: S.key }, 'dws'),
            h('span', { style: { ...S.value, ...(dws.installed ? S.ok : S.bad) } },
              dws.installed ? `已安装 ${dws.version ?? ''}` : `未找到（${dws.path ?? 'dws'}）`),
            h('span', { style: S.key }, '登录状态'),
            h('span', { style: { ...S.value, ...(dws.loggedIn ? S.ok : S.warn) } },
              dws.loggedIn ? `已登录，凭证有效期至 ${String(dws.expiresAt ?? '未知').slice(0, 19)}` : '未登录或凭证已过期'),
            h('span', { style: S.key }, '当前等待'),
            h('span', { style: S.value }, `${status?.pending ?? 0} 条`)),
          dws === undefined ? null : h('p', { style: S.hint },
            '双向收发（推卡片 + 读回复）依赖本机 dws；只用 webhook 推送时可以不用 dws，但也收不到回复。'),
          dws === undefined || dws.installed ? null : h('p', { style: { ...S.hint, ...S.bad } }, '请先安装并登录 dws：`dws auth login`。')),

        h('div', { style: S.section },
          h('h3', { style: S.title }, '目标会话'),
          h(Row, { label: '群聊', hint: groups.length === 0 ? '没能从 dws 读到群列表，可直接填写 openConversationId。' : undefined },
            groups.length > 0
              ? h('select', {
                  style: S.input,
                  value: knownGroup ? form.targetId : '',
                  onChange: event => patch('targetId')(event.target.value),
                },
                h('option', { value: '' }, '（选择要推送的群）'),
                groups.map(group => h('option', { key: group.id, value: group.id },
                  `${group.name}${group.memberCount === undefined ? '' : ` · ${group.memberCount} 人`}`)))
              : null),
          knownGroup ? null : h('p', { style: { ...S.hint, ...(form.targetId ? S.warn : S.bad) } },
            form.targetId ? `当前目标不在群列表里：${form.targetId}` : '还没选目标群。'),
          h(Row, {
            label: '发送方式',
            hint: 'dws：用机器人发（只有它能 @ 你）；「以我本人身份」：用 dws 直接以你的钉钉账号发，不需要机器人，但不能 @ 自己；Webhook：群自定义机器人地址（只能发、读不到回复、不能 @）。',
          },
            h('select', {
              style: S.input,
              value: form.pushMode,
              onChange: event => patch('pushMode')(event.target.value),
            },
              h('option', { value: 'dws' }, 'dws（机器人 robotCode）'),
              h('option', { value: 'user' }, '以我本人身份（dws，无需机器人）'),
              h('option', { value: 'webhook' }, 'Webhook 地址'))),
          form.pushMode === 'webhook'
            ? h('p', { style: S.hint },
              'Webhook 只能发消息，读不到群里的回复，所以「群里回一句就裁决」在这个模式下不可用；'
              + '要支持回复裁决，仍然需要一个 dws 机器人（robotCode）。')
            : null,
          form.pushMode === 'webhook'
            ? h(Row, {
                label: 'Webhook 地址',
                hint: '机器人设置页里的完整地址，必须带 access_token；丢了或重置过就会报 300005 token is not exist。',
              },
                h('input', {
                  style: S.input,
                  value: form.webhookUrl,
                  placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=…',
                  onChange: event => patch('webhookUrl')(event.target.value),
                }))
            : form.pushMode === 'user'
              ? h('p', { style: S.hint }, '以你本人的钉钉身份发送，不需要机器人；群里回复仍然是你在回，裁决照常可用。')
              : h(Row, { label: '机器人' },
            bots.length > 0
              ? h('select', {
                  style: S.input,
                  value: bots.some(bot => bot.code === form.robotCode) ? form.robotCode : '',
                  onChange: event => patch('robotCode')(event.target.value),
                },
                h('option', { value: '' }, '（选择发消息的机器人）'),
                bots.map(bot => h('option', { key: bot.code, value: bot.code }, bot.name)))
              : h('div', null,
                h('input', {
                  style: S.input,
                  value: form.robotCode,
                  onChange: event => patch('robotCode')(event.target.value),
                  placeholder: 'robotCode',
                }),
                h('p', { style: S.hint },
                  '这里没列出机器人，说明当前 dws 账号名下没有可用机器人。'
                  + '发消息用的是机器人（不是 stream 连接）；一个都没有时只能改用 Webhook 地址。')))),

        h('div', { style: S.section },
          h('h3', { style: S.title }, '读取与行为'),
          h(Row, { label: '轮询间隔（秒）', hint: '每这么多秒读一次群消息找回复。' },
            h('input', {
              style: S.input, type: 'number', min: 5, max: 600, value: form.pollSeconds,
              onChange: event => patch('pollSeconds')(event.target.value),
            })),
          h(Row, {
            label: '谁可以在群里替你拍板',
            hint: '不勾任何人 = 这个群里所有真人都算。勾了之后只认这些人。',
          },
          members === null
            ? h('p', { style: S.hint }, '正在读取群成员…')
            : members.length === 0
              ? h('p', { style: S.hint }, '没读到成员列表；不改这一项就按「任何人」处理。')
              : h('div', { style: S.memberList },
                members.map(member => h('label', { key: member.id, style: S.check },
                  h('input', {
                    type: 'checkbox',
                    checked: form.allowSenders.includes(member.id),
                    onChange: event => {
                      const next = event.target.checked
                        ? [...form.allowSenders, member.id]
                        : form.allowSenders.filter(id => id !== member.id)
                      patch('allowSenders')(next)
                    },
                  }),
                  h('span', null, `${member.name}${member.role ? `（${member.role}）` : ''}`)))),
          members !== null && members.length > 0
            ? h('p', { style: S.hint }, form.allowSenders.length === 0
              ? '当前：任何人'
              : `当前：${members.filter(m => form.allowSenders.includes(m.id)).map(m => m.name).join('、') || '（已勾选的人不在这个群里）'}`)
            : null),
          h(Check, {
            label: '需要决策的卡片 @ 我',
            checked: form.pushMode === 'dws' && form.atOnDecision,
            onChange: value => { if (form.pushMode === 'dws') patch('atOnDecision')(value) },
          }),
          h('p', { style: S.hint },
            form.pushMode !== 'dws'
              ? (form.pushMode === 'user'
                ? '「以我本人身份」发送时无法 @ 你：卡片是你自己的钉钉账号发的，@ 自己没有意义。'
                  + '需要 @ 就改用上面的「dws（机器人 robotCode）」——机器人发送才能 @ 你。'
                : 'Webhook 方式无法 @ 你：群自定义机器人拿不到你的工号。'
                  + '需要 @ 就改用「dws（机器人 robotCode）」。')
              : '只 @ 需要你决策的卡片（审批/提问/正文里的待确认），「跑完了」不会 @。'
                + ' @ 的对象默认是你本人（工号取自 dws 登录态），也可以在 push.atUserIds 里指定别人。'),
          h(Check, { label: '在群里直接回复就裁决', checked: form.answerInChat, onChange: patch('answerInChat') }),
          h(Check, { label: '只有一张卡在等时也允许不带 #token 的裸回复', checked: !form.requireToken, onChange: value => patch('requireToken')(!value) }),
          h(Check, { label: '也转发「文本里问的待确认」', checked: form.textQuestions, onChange: patch('textQuestions') }),
          h(Check, { label: '跑完了也发一条（不需要回复）', checked: form.completionNotify, onChange: patch('completionNotify') }),
          h(Check, {
            label: '只在「未读」时发完成通知（与列表里的绿点同判据）',
            checked: form.completionOnlyUnread,
            onChange: patch('completionOnlyUnread'),
          }),
          h('p', { style: S.hint }, form.completionOnlyUnread
            ? '只看真实未读：你正看着这个会话时不会推送；「跑完了」与「跑挂了」是两种语气。下面那个秒数门槛在这种情况下不起作用。'
            : '默认关。打开后按宿主的未读状态判定，正看着的会话不推。'),
          h(Row, { label: '只在跑超过多少秒的轮次发完成通知', hint: '0 表示每轮都发；失败的轮次不受这个门槛限制。开启「只在未读时」后此项不参与判定。' },
            h('input', {
              style: S.input, type: 'number', min: 0, max: 3600, value: form.completionMinSeconds,
              onChange: event => patch('completionMinSeconds')(event.target.value),
            })),
          h(Check, { label: '子代理会话也转发', checked: form.includeSubagents, onChange: patch('includeSubagents') }),
          h(Row, {
            label: '忽略这些 id 前缀的会话',
            hint: '逗号分隔。比如编排器/工人型会话（orchestrator-、worker-）本身不是子代理，但也在自己跑——想少收就填进来。',
          },
            h('input', {
              style: S.input,
              value: (form.ignoreSessionIdPrefixes ?? []).join(', '),
              placeholder: 'orchestrator-, worker-',
              onChange: event => patch('ignoreSessionIdPrefixes')(event.target.value.split(',').map(part => part.trim()).filter(part => part !== '')),
            }))),

        h('div', { style: S.actions },
          h('button', { style: { ...S.button, ...S.primary }, disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          h('button', { style: S.button, disabled: busy, onClick: test }, '测试发送'),
          h('button', { style: S.button, disabled: busy, onClick: () => {
            void load()
            setProbe(null)
            call('/probe').then(setProbe).catch(error => setProbe({ error: String(error.message ?? error) }))
            call('/options').then(setOptions).catch(() => setOptions({ groups: [], bots: [] }))
          } }, '重新读取')),

        note === null ? null : h('p', { style: { ...S.state, ...(note.ok ? S.ok : S.bad) } }, note.text),

        status?.config?.problems?.length > 0
          ? h('p', { style: { ...S.state, ...S.warn } }, `配置提醒：${status.config.problems.join('；')}`)
          : null)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'decision-dingtalk',
          order: 62,
          label: () => '等你决策 · 钉钉',
        }, Panel))
      },
    }
  },
})