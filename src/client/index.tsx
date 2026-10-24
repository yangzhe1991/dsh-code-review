/**
 * @yangzhe1991/dsh-code-review 插件,浏览器半 —— Git Diff 独立审查标签页。
 *
 * 交互:聊天窗口内保持官方原始显示(不展开、不转换),检测到 git diff
 * 输出的块上自动加一个「在新标签页打开」按钮;点击后在独立浏览器标签
 * 页渲染完整双列 Code Review 视图(见 diff-view.ts)。弹窗必须由用户
 * 手势触发,所以标签页只能做成按钮形态。
 *
 * 三个按钮注入来源(互补,覆盖 diff 出现的两个面):
 * 1. DOM 探测:markdown 代码块(.md-code-block,```diff/```patch 或内容
 *    形似 diff)与详情面板里的终端卡片([data-terminal])。流式期间内容
 *    持续变化,去抖稳定后才加按钮;内容不再形似 diff 时移除按钮。
 * 2. 数据层:bash 工具结果输出形似 diff 时,折叠的工具行在 DOM 里没有
 *    输出内容(随展开才挂载),纯 DOM 探测看不到 —— 由 session 作用域
 *    组件订阅 chat 快照,把结果文本按节点 key 存表,扫描器给对应的
 *    工具行本体([data-sample="bash"])加按钮。工具行内的终端卡片探测
 *    会跳过(避免同一块出现两个按钮)。
 * 3. 独立审查页:「AI 审查」按钮经 postMessage 把 diff 原文回传到本页
 *    (blob 页没有宿主路由与 composer 的访问权),走同一个发起函数。
 *
 * 本地路径查看 chip(0.2.0 起):对话里出现「绝对路径 .diff/.patch 文件」
 * 时,自动变成可点击的查看按钮 —— 反引号内的路径原地变内联 chip(跟在
 * code 元素后),纯文本路径在消息下方补一行右对齐 chip;bash 工具结果里
 * 的路径加在工具行按钮排里。点击后浏览器半向宿主路由
 * /dsh-code-review/diff?path=… 拉取文件内容(浏览器读不了本地文件,必须
 * 由宿主代读),再打开现有独立审查页。扫描口径见 diff-path.ts。
 *
 * 一键 AI 审查(0.3.0 起):所有带「新标签页打开」按钮的地方(代码块/
 * 终端卡片/bash 工具行/独立审查页)再加一个「AI 审查」按钮 —— 点击后
 * 把 diff 暂存到宿主临时文件(POST /dsh-code-review/ai-review),组装
 * 「创建干净上下文 sub agent 独立审查,并用 send_message 讨论到达成
 * 一致」的指令写入当前会话 composer 并自动发送。指令驱动主 agent 委派
 * 而非插件直接创建 sub agent:浏览器端没有创建 sub agent 的官方通道,
 * spawn_teammate / subagent 工具在主 agent 手里(见 startAiReview)。
 *
 * 前端结构版本备忘(0.1.2-alpha.4 起):
 * - markdown 代码块结构变为 [bannerWrap[banner[infostring, action]], body],
 *   banner 外多包一层 sticky 的 bannerWrap;语言标签在 infostring 里;
 * - chat 快照从 useSession((s) => s.chat) 迁移到会话标准 hook useChat
 *   (dsh-client-ui-chat 注册),DiffToolButtonWatcher 已适配并保留旧路径;
 * - inputActions 仍是会话标准 props(conversation 插件提供),评论回传
 *   路径不受影响;0.3.0 起额外探测可选的 submit action(自动发送)。
 */
import { useEffect } from 'react'
// 官方模式:ClientContext 就是 cordis 的 Context(服务经声明合并挂在上面)。
// 旧版本从这里导入过 @deepseek-ai/dsh-client-runtime/client,该包已随 dsh 0.1.2 停产。
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// 声明合并:ctx.slots 由 ui-renderer 挂载到 cordis Context(官方同款导入)。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// 触发 SlotMap 声明合并:shell.overlay 由 layout、header.actions 由 conversation 声明。
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// 声明合并:官方 locale 服务挂载在 cordis Context 上(由 dsh-client-locale
// 提供;类型为 unknown,运行时做形状校验 —— 不直接依赖该包的类型)。
import type {} from '@deepseek-ai/cordis'
import { isDiffText, parseGitDiff } from './diff-parse'
import { cleanDiffPath, findDiffPaths } from './diff-path'
import { buildCommentReport, buildStandaloneHtml, buildReviewPrompt, CR_TEXTS } from './diff-view'
import type { CrTexts, Lang, ReviewComment } from './diff-view'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 官方 locale 服务(可选:官方装配不含 locale 时为 undefined)。 */
    locale?: unknown
  }
}

// —— 可调参数 ——

/** 稳定去抖窗口:内容在这个窗口内不再变化才加按钮(流式期间不断重置)。 */
const STABLE_MS = 1000
/** 全量扫描去抖(MutationObserver 触发频繁,合并成一次扫描)。 */
const SCAN_DEBOUNCE = 300
/** 解析失败后的重试间隔(畸形 diff 内容稳定后可能变合法)。 */
const RETRY_MS = 3000
/** 兜底全量扫描间隔:覆盖任何漏掉的 mutation 路径(理论不该有)。 */
const SAFETY_SCAN_MS = 10000

/** 注入的 <style> 是否已存在,避免重复注入。 */
let styleInjected = false

// —— 按钮样式(官方语义变量,深浅主题自动适配)——

const BUTTON_CSS = `
/* 主按钮:「在新标签页打开」—— 品牌蓝实心 + 白字,深浅主题都醒目 */
.dsh-cr-openbtn {
  margin-left: auto;
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: #fff;
  background: var(--dsw-alias-state-business-primary, #3b6fe0);
  border: none;
  border-radius: 8px;
  padding: 2px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-cr-openbtn:hover {
  filter: brightness(1.1);
}
/* 次按钮:「展开/收起」—— 保持低调,不与主按钮抢视线 */
.dsh-cr-foldbtn {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 1px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-cr-foldbtn:hover {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l3);
}
/* AI 审查按钮:品牌蓝描边空心,与主按钮(实心)区分层级、比次按钮醒目 */
.dsh-cr-aibtn {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-business-primary, #3b6fe0);
  background: transparent;
  border: 1px solid var(--dsw-alias-state-business-primary, #3b6fe0);
  border-radius: 8px;
  padding: 1px 10px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-cr-aibtn:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6fe0) 10%, transparent);
}
.dsh-cr-aibtn:disabled {
  opacity: 0.6;
  cursor: default;
}
.dsh-cr-aibtn[data-error='true'] {
  color: var(--dsw-alias-state-error-primary, #d92d20);
  border-color: var(--dsw-alias-state-error-primary, #d92d20);
}
/* 按钮行容器:两个按钮装进一个右对齐的独立行。
 * 新前端代码块结构是 bannerWrap(块级 sticky)包着 banner,直接 append
 * 会被挤在 banner 之下且靠左;官方复制按钮所在 .action 也是 flex 并排,
 * 插件按钮塞进去会跟复制按钮争位。做成独立行后:旧 banner(flex)里它是
 * 靠右的 flex 项,新 bannerWrap(块级)里它整行右对齐,避免争位。 */
.dsh-cr-row {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  flex: none;
  margin-left: auto;
  padding: 4px 12px 7px;
}
/* 本地路径查看 chip:反引号内联形态与消息级/工具行形态共用,
 * 主色描边的小胶囊;内联形态更小更隐身,不抢正文视线。 */
.dsh-cr-pathchip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: min(320px, 100%);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-business-primary, #3b6fe0);
  background: var(--dsw-alias-bg-base, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, #e5e5e7);
  border-radius: 8px;
  padding: 1px 8px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}
.dsh-cr-pathchip:hover {
  border-color: var(--dsw-alias-state-business-primary, #3b6fe0);
  background: var(--dsw-alias-bg-layer-1, #f7f7f8);
}
.dsh-cr-pathchip[data-error='true'] {
  color: var(--dsw-alias-state-error-primary, #d92d20);
  border-color: var(--dsw-alias-state-error-primary, #d92d20);
}
/* 内联形态:跟在 code 元素后,不改段落行高 */
.dsh-cr-pathchip[data-inline='true'] {
  margin: 0 2px 0 4px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 16px;
}
`

/** 全局注入一次按钮样式(浏览器端 bundle 的模块级副作用)。 */
function ensureStyle(): void {
  if (styleInjected || typeof document === 'undefined') return
  styleInjected = true
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-code-review'
  tag.textContent = BUTTON_CSS
  document.head.appendChild(tag)
}

// —— 独立标签页打开 ——

/** 独立标签页需要继承的 DSW 主题变量(取不到时给浅色近似值兜底)。 */
const THEME_VAR_DEFAULTS: Record<string, string> = {
  '--dsw-alias-bg-base': '#ffffff',
  '--dsw-alias-bg-layer-1': '#f7f7f8',
  '--dsw-alias-markdown-code-block': '#f4f4f5',
  '--dsw-alias-label-primary': '#1a1a1a',
  '--dsw-alias-label-secondary': '#555555',
  '--dsw-alias-label-tertiary': '#888888',
  '--dsw-alias-border-l2': '#e5e5e7',
  '--dsw-alias-border-l3': '#cfcfd2',
  '--dsw-alias-state-error-primary': '#d92d20',
  '--dsw-alias-state-success-primary': '#12b76a',
  '--dsw-alias-state-business-primary': '#3b6fe0',
  '--ds-font-family-code': 'ui-monospace, SFMono-Regular, Menlo, monospace',
  // 语法高亮 token 颜色:官方 shiki 主题变量(与 DSH 深浅主题一致)。
  '--shiki-token-keyword': '#7c3aed',
  '--shiki-token-string': '#16a34a',
  '--shiki-token-comment': '#9aa0a6',
  '--shiki-token-constant': '#d97706',
  '--shiki-token-function': '#2563eb',
}

/** 从宿主页面收集主题变量的实际值(独立标签页与 DSH 深浅色保持一致)。 */
function collectThemeVars(): Record<string, string> {
  const out: Record<string, string> = {}
  const styles = getComputedStyle(document.body)
  for (const name of Object.keys(THEME_VAR_DEFAULTS)) {
    const value = styles.getPropertyValue(name).trim()
    out[name] = value !== '' ? value : THEME_VAR_DEFAULTS[name]
  }
  return out
}

/**
 * 打开独立审查标签页。必须在用户点击手势内同步执行(Blob URL 生成 +
 * window.open 全同步),否则会被浏览器弹窗拦截。URL 延迟释放。
 * 返回的子窗口引用登记进 reviewWindows,评论回传时校验消息来源。
 */
/** 官方 locale 服务的最小形状(运行时形状校验,不依赖官方包类型)。 */
interface LocaleService {
  getLocale(): { active: string }
}

/** 官方 locale 服务(apply 时接管;官方装配不含 locale 时留 null)。 */
let localeService: LocaleService | null = null

/**
 * 检测 DSH 界面语言:优先官方 locale 服务(用户设置 > 浏览器语言),
 * 拿不到时退回浏览器语言(navigator),非 zh 一律按英文。
 * 每次现读 —— 用户在设置里切换语言后,下一次生成按钮/标签页即生效,
 * 无需订阅 locale/change 事件。
 */
function detectLang(): Lang {
  if (localeService !== null) {
    return localeService.getLocale().active === 'en' ? 'en' : 'zh'
  }
  const nav = navigator.languages?.[0] ?? navigator.language ?? ''
  return nav.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function openReviewTab(text: string): void {
  const files = parseGitDiff(text)
  if (files.length === 0) return
  const html = buildStandaloneHtml(files, collectThemeVars(), text, detectLang())
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  // 顺带清掉已关闭的旧子窗口引用。
  for (const win of reviewWindows) {
    if (win === null || win.closed) reviewWindows.delete(win)
  }
  const win = window.open(url, '_blank')
  if (win !== null) reviewWindows.add(win)
  window.setTimeout(() => URL.revokeObjectURL(url), 60000)
}

// —— 评论回传(独立标签页 → DSH 对话框)——

/** 本插件打开的审查子窗口(消息来源校验用)。 */
const reviewWindows = new Set<Window | null>()

/**
 * 当前会话的 composer 写入器(header.actions 组件挂载时注册)。
 *
 * 0.3.0 起 ai 按钮除了 setDraft 还要 submit(一键 AI 审查:指令写入
 * 草稿后自动发送,不需要用户再按一次回车)。官方 inputActions 的
 * submit 在 0.1.x 上可能不存在,这里做成可选,运行时探测。
 */
interface ComposerApi {
  setDraft(text: string): void
  submit?(): void
}

let composerApi: ComposerApi | null = null

// —— AI 审查(一键创建干净上下文的 sub agent 独立审查)——

/** AI 审查暂存路由(与 node 半 AI_REVIEW_ROUTE_PATH 对应)。 */
const AI_REVIEW_ROUTE = '/dsh-code-review/ai-review'
/**
 * 内联降级上限(字符数):宿主半路由不可用(典型:插件升级后 dsh web
 * 还没重启)且 diff 不超过该大小时,把 diff 直接内联进指令文本发送;
 * 超过则放弃并给按钮错误态(内联大 diff 会污染主对话上下文,得不偿失)。
 */
const AI_INLINE_LIMIT = 12000
/** AI 审查发起中的按钮集合(防双击重复发送,单飞不排队)。 */
const aiInFlight = new Set<HTMLElement>()

/**
 * startAiReview 的结果(三态,反馈文案与独立页回执据此区分):
 * - sent:指令已写入 composer 且自动发送(宿主有 submit action);
 * - drafted:只写入了草稿(旧宿主没有 submit,用户需手动回车);
 * - failed:发起失败(无会话/暂存降级不可用/composer 抛错)。
 */
type AiOutcome = 'sent' | 'drafted' | 'failed'

/**
 * 一键 AI 审查:把 diff 暂存到宿主临时文件 → 组装「创建干净上下文
 * sub agent 审查并讨论到达成一致」的指令 → 写入当前会话 composer 并
 * 自动发送。返回三态结果(独立页消息通道据此回执 drafted 标记)。
 *
 * 指令经 composer 走用户消息通道 —— 浏览器端没有创建 sub agent 的
 * 官方 API,主 agent 才持有 spawn_teammate / subagent 工具,所以由
 * 指令驱动它委派(见 diff-view.ts buildReviewPrompt 的设计注释)。
 *
 * composerApi 在进入函数时捕获引用:await fetch 期间用户可能切换
 * 会话,模块级变量会被新会话的 watcher 重写;捕获保证指令落在
 * 「点击时所看的会话」,与点击意图一致(竞态由共识审查 P2 #3 确认)。
 * @param diffText 待审查的 diff 原文(调用方已保证形似 diff)。
 * @param btn 触发的按钮(成功/失败给短暂可视反馈;独立页通道传 null)。
 */
async function startAiReview(diffText: string, btn: HTMLElement | null): Promise<AiOutcome> {
  const api = composerApi
  if (btn !== null && aiInFlight.has(btn)) return 'failed'
  if (api === null) {
    console.warn('[dsh-code-review] AI 审查不可用:当前没有打开中的会话(composer 未注册)')
    return 'failed'
  }
  if (btn !== null) {
    aiInFlight.add(btn)
    btn.setAttribute('disabled', 'true')
  }
  const texts = CR_TEXTS[detectLang()]
  const finish = (outcome: AiOutcome): AiOutcome => {
    if (btn === null || !btn.isConnected) {
      if (btn !== null) aiInFlight.delete(btn)
      return outcome
    }
    aiInFlight.delete(btn)
    btn.removeAttribute('disabled')
    if (outcome === 'sent' || outcome === 'drafted') {
      // 旧宿主只填了草稿,反馈文案必须如实区分(共识审查 P2 #2)。
      btn.textContent = outcome === 'sent' ? texts.aiSent : texts.aiDrafted
      window.setTimeout(() => {
        if (btn.isConnected) btn.textContent = texts.aiReview
      }, 2000)
    } else {
      btn.dataset.error = 'true'
      btn.textContent = texts.aiFailed
      btn.title = texts.aiFailedTitle
      window.setTimeout(() => {
        if (!btn.isConnected) return
        delete btn.dataset.error
        btn.textContent = texts.aiReview
        btn.title = texts.aiReviewTitle
      }, 3500)
    }
    return outcome
  }
  try {
    let ref: { kind: 'file'; path: string } | { kind: 'inline'; text: string }
    try {
      const res = await fetch(AI_REVIEW_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: diffText }),
      })
      if (!res.ok) throw new Error(`http ${res.status}`)
      const data = (await res.json()) as { ok?: boolean; path?: string; error?: string }
      if (data.ok !== true || typeof data.path !== 'string') throw new Error(data.error ?? 'bad-response')
      ref = { kind: 'file', path: data.path }
    } catch (err) {
      // 暂存失败(宿主半是旧版/dsh web 未重启/网络断):小 diff 内联降级,
      // 大 diff 放弃 —— 宁可失败也不把几百 KB 的 diff 灌进用户消息。
      console.warn('[dsh-code-review] AI 审查 diff 暂存失败,尝试内联降级:', err)
      if (diffText.length > AI_INLINE_LIMIT) return finish('failed')
      ref = { kind: 'inline', text: diffText }
    }
    api.setDraft(buildReviewPrompt(ref, detectLang()))
    api.submit?.()
    return finish(api.submit !== undefined ? 'sent' : 'drafted')
  } catch (err) {
    console.warn('[dsh-code-review] AI 审查发起失败:', err)
    return finish('failed')
  }
}

/** 校验回传评论的形状,过滤非法条目(跨窗口数据不可信)。 */
function sanitizeComments(raw: unknown): ReviewComment[] {
  if (!Array.isArray(raw)) return []
  const out: ReviewComment[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const c = item as { path?: unknown; lineNo?: unknown; text?: unknown }
    if (typeof c.path !== 'string' || typeof c.lineNo !== 'number' || typeof c.text !== 'string') continue
    if (c.text.trim() === '') continue
    out.push({ path: c.path, lineNo: Math.trunc(c.lineNo), text: c.text })
  }
  return out
}

/**
 * 处理审查页回传的消息,两种类型:
 * - comments:组装「文件名:行号 — 评论」报告文本,写入当前会话的
 *   composer,并向子窗口回执;
 * - ai:独立页「AI 审查」按钮的 diff 原文,走 startAiReview 全流程
 *   (暂存 → 指令 → 写入并发送),结果回执给子窗口展示。
 * 消息来源校验:必须是本插件打开的窗口(与 origin 相比更可靠,blob
 * 子窗口的 origin 语义有差异)。
 */
function handleReviewMessage(event: MessageEvent): void {
  const data = event.data
  if (typeof data !== 'object' || data === null) return
  if (data.type !== 'dsh-code-review-comments' && data.type !== 'dsh-code-review-ai') return
  if (!reviewWindows.has(event.source as Window | null)) return
  const source = event.source as Window
  if (data.type === 'dsh-code-review-ai') {
    // 独立页回传的 diff 原文:形状校验通过才发起,结果回执。ack 带
    // drafted 标记:旧宿主(无 submit)只填了草稿,独立页据此显示
    // 「已填入草稿」而不是「已发起」(共识审查 P2 #2 的独立页半边)。
    const text = typeof data.text === 'string' ? data.text : ''
    if (text === '' || !isDiffText(text)) {
      source.postMessage({ type: 'dsh-code-review-ai-ack', ok: false }, '*')
      return
    }
    void startAiReview(text, null).then((outcome) => {
      source.postMessage({
        type: 'dsh-code-review-ai-ack',
        ok: outcome !== 'failed',
        drafted: outcome === 'drafted',
      }, '*')
    })
    return
  }
  const comments = sanitizeComments(data.comments)
  const kind = data.kind === 'lgtm' ? 'lgtm' : 'comment'
  // 纯 LGTM 允许 0 条评论(报告只有批准声明一行);纯评论仍要求至少一条。
  if (comments.length === 0 && kind !== 'lgtm') return
  const report = buildCommentReport(comments, kind, detectLang())
  if (composerApi !== null) {
    composerApi.setDraft(report)
    source.postMessage({ type: 'dsh-code-review-ack', ok: true }, '*')
  } else {
    source.postMessage({ type: 'dsh-code-review-ack', ok: false }, '*')
  }
}

// —— 按钮注入(纯 DOM,不依赖 React)——

/**
 * 给宿主元素(代码块 banner / 终端卡片 header / bash 工具行本体)加按钮:
 * ①「在新标签页打开」;②「AI 审查」(一键创建干净上下文 sub agent
 * 独立审查,指令自动发送到当前会话);③ 代码块场景再加「展开/收起」
 * 开关(默认折叠原始 diff 文本,聊天流保持紧凑)。已存在的按钮跳过。
 * @param host 按钮挂载点(React 不追踪我们的节点,重渲染一般不动它)。
 * @param getText 点击时获取 diff 原始文本(现读,避免过期引用)。
 * @param fold 代码块折叠开关(非代码块场景传 null)。
 */
function ensureButtons(
  host: HTMLElement,
  getText: () => string | null,
  fold: { folded: boolean; onToggle: () => void } | null,
): void {
  const texts = CR_TEXTS[detectLang()]
  // 按钮统一装进插件自己的行容器(见 BUTTON_CSS 里 .dsh-cr-row 的注释),
  // 新旧前端结构下都靠右、不干扰官方布局。
  let row: HTMLElement | null = host.querySelector('[data-dsh-cr-row]')
  if (row === null) {
    const created = document.createElement('div')
    created.className = 'dsh-cr-row'
    created.dataset.dshCrRow = ''
    host.appendChild(created)
    row = created
  }
  if (row.querySelector('[data-dsh-cr-btn]') === null) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'dsh-cr-openbtn'
    btn.dataset.dshCrBtn = ''
    btn.textContent = texts.openTab
    btn.title = texts.openTabTitle
    btn.addEventListener('click', (event) => {
      // bash 工具行本体整行可点(展开),必须阻止事件传播到官方点击。
      event.stopPropagation()
      event.preventDefault()
      const text = getText()
      if (text !== null) openReviewTab(text)
    })
    row.appendChild(btn)
  }
  if (row.querySelector('[data-dsh-cr-ai]') === null) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'dsh-cr-aibtn'
    btn.dataset.dshCrAi = ''
    btn.textContent = texts.aiReview
    btn.title = texts.aiReviewTitle
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      event.preventDefault()
      const text = getText()
      if (text === null || !isDiffText(text)) return
      void startAiReview(text, btn)
    })
    row.appendChild(btn)
  }
  if (fold !== null && row.querySelector('[data-dsh-cr-fold]') === null) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'dsh-cr-foldbtn'
    btn.dataset.dshCrFold = ''
    btn.textContent = fold.folded ? texts.expand : texts.collapse
    btn.title = fold.folded ? texts.expandTitle : texts.collapseTitle
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      event.preventDefault()
      fold.onToggle()
    })
    row.appendChild(btn)
  }
}

/** 移除宿主上的所有按钮(内容不再形似 diff / 解析失败时)。 */
function removeButtons(host: HTMLElement): void {
  for (const btn of host.querySelectorAll('[data-dsh-cr-btn], [data-dsh-cr-fold], [data-dsh-cr-ai]')) {
    btn.remove()
  }
  // 顺带移除空的按钮行容器,避免残留 padding 白边;
  // 容器里还挂着路径 chip(见下)时不摘,避免误删。
  const row = host.querySelector('[data-dsh-cr-row]')
  if (row instanceof HTMLElement && row.querySelector('[data-dsh-cr-btn], [data-dsh-cr-fold], [data-dsh-cr-ai], [data-dsh-cr-pathchip]') === null) {
    row.remove()
  }
}

// —— 本地路径查看 chip ——

/** 取路径的文件名部分(chip 显示用,完整路径放 title)。 */
function basenameOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

/**
 * 点击路径 chip:先异步向宿主路由拉取文件内容(本地毫秒级),成功后用与
 * git diff 按钮完全同款的「window.open(blob URL)」打开独立审查页 —— 该
 * 路径已在生产验证,不涉及跨窗口导航策略。弹窗被拦(严格设置/激活过期)
 * 时退回「同步开占位窗 + document.write」:点击仍在用户手势激活期内,
 * document.write 不走跨窗口 blob 导航,任何浏览器都放行;仍失败则 chip
 * 置为错误态给出可见反馈。
 */
function openPathReviewTab(path: string, chip: HTMLButtonElement): void {
  void (async () => {
    let html: string
    try {
      const res = await fetch(`/dsh-code-review/diff?path=${encodeURIComponent(path)}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(`http ${res.status}`)
      const data = (await res.json()) as { ok?: boolean; text?: string; error?: string }
      if (data.ok !== true || typeof data.text !== 'string') throw new Error(data.error ?? 'bad-response')
      // 文件后缀是 .diff,但内容可能是空文件/非 diff 文本:解析验证后再开页。
      if (parseGitDiff(data.text).length === 0) throw new Error('not-a-diff')
      html = buildStandaloneHtml(parseGitDiff(data.text), collectThemeVars(), data.text, detectLang())
    } catch (err) {
      console.warn('[dsh-code-review] 本地 diff 读取失败:', path, err)
      markPathChipError(chip)
      return
    }
    // —— 内容就绪,开始开窗 ——
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    const win = window.open(url, '_blank')
    if (win !== null) {
      reviewWindows.add(win)
      window.setTimeout(() => URL.revokeObjectURL(url), 60000)
      return
    }
    // 常规弹窗(blob URL)被拦:同步开 about:blank 占位窗再写入内容。
    const fallback = window.open('', '_blank')
    if (fallback !== null) {
      try {
        fallback.document.open()
        fallback.document.write(html)
        fallback.document.close()
        reviewWindows.add(fallback)
        return
      } catch (err) {
        console.warn('[dsh-code-review] 占位窗写入失败:', path, err)
        fallback.close()
      }
    }
    markPathChipError(chip)
  })()
}

/** 把 chip 置为短暂错误态(读取失败),3 秒后恢复文案与样式。 */
function markPathChipError(chip: HTMLButtonElement | null): void {
  if (chip === null || !chip.isConnected) return
  const texts = CR_TEXTS[detectLang()]
  const path = chip.dataset.path ?? ''
  chip.dataset.error = 'true'
  chip.title = texts.pathReadFailed
  chip.textContent = texts.pathReadFailed
  window.setTimeout(() => {
    if (!chip.isConnected) return
    delete chip.dataset.error
    chip.title = texts.viewPathTitle(path)
    chip.textContent = `${basenameOf(path)} ${texts.viewPath}`
  }, 3000)
}

/** 造一个路径查看 chip(内联/消息级共用)。 */
function createPathChip(path: string, texts: CrTexts, inline: boolean): HTMLButtonElement {
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'dsh-cr-pathchip'
  chip.dataset.dshCrPathchip = ''
  chip.dataset.path = path
  if (inline) chip.dataset.inline = 'true'
  chip.textContent = `${basenameOf(path)} ${texts.viewPath}`
  chip.title = texts.viewPathTitle(path)
  chip.addEventListener('click', (event) => {
    // 消息正文整体可能有复制/选择行为,必须阻止事件冒泡。
    event.stopPropagation()
    event.preventDefault()
    openPathReviewTab(path, chip)
  })
  return chip
}

/**
 * 消息级 matching 结果:反引号内联(code 元素)匹配 + 需要消息级 chip 的
 * 纯文本路径。同一路径若已有内联 chip,不再进 plain(避免重复)。
 */
interface RowPathMatches {
  /** 内联匹配:code 元素引用 + 路径。 */
  inline: Array<{ el: HTMLElement; path: string }>
  /** 纯文本路径(消息下方右对齐 chip 行)。 */
  plain: string[]
}

/** 匹配签名(内容变更判断用):内联路径按出现序 + plain 排序。 */
function rowPathSig(m: RowPathMatches): string {
  return JSON.stringify([...m.inline.map((i) => i.path), ...[...m.plain].sort()])
}

/**
 * 探测一个消息行(assistant / user / steering 等)里的本地 diff 路径。
 *
 * 用 TreeWalker 遍历文本节点,跳过思考折叠条([data-variant="think"])、
 * markdown 代码块(有自己的 diff 按钮机制)与插件自己插入的节点。
 * 文本节点位于内联 code 元素内且整段就是一个路径时,记为内联匹配(原地
 * 在 code 元素后面插 chip);其余文本节点里扫描出的路径进 plain。
 * 注意:只读不写文本节点——对 React 管理的文本节点做拆分会把流式渲染
 * 搞坏,所以纯文本路径一律走消息级 chip,不做原地改造。
 */
function collectRowPathMatches(row: HTMLElement): RowPathMatches {
  const inline: Array<{ el: HTMLElement; path: string }> = []
  const plain: string[] = []
  const inlineSeen = new Set<HTMLElement>()
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement
      if (parent === null) return NodeFilter.FILTER_REJECT
      if (parent.closest('[data-variant="think"], .md-code-block, [data-dsh-cr-pathchip], [data-dsh-cr-pathrow]') !== null) {
        // REJECT = 连同子树一起跳过。
        return NodeFilter.FILTER_REJECT
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  let node = walker.nextNode()
  while (node !== null) {
    const parent = (node as Text).parentElement
    if (parent !== null && parent.tagName === 'CODE' && !inlineSeen.has(parent)) {
      const path = cleanDiffPath(parent.textContent ?? '')
      if (path !== null) {
        inline.push({ el: parent, path })
        inlineSeen.add(parent)
        node = walker.nextNode()
        continue
      }
      // code 元素整段不是单一路径(多路径/带多余文字):按普通文本处理。
    }
    for (const path of findDiffPaths((node as Text).nodeValue ?? '')) plain.push(path)
    node = walker.nextNode()
  }
  const inlinePaths = new Set(inline.map((i) => i.path))
  return { inline, plain: [...new Set(plain)].filter((p) => !inlinePaths.has(p)) }
}

/** 清掉一个消息行上的全部路径 chip(内联 + 消息级行)。 */
function removeRowPathChips(row: HTMLElement): void {
  for (const chip of row.querySelectorAll<HTMLElement>('[data-dsh-cr-pathchip]')) chip.remove()
  for (const container of row.querySelectorAll<HTMLElement>('[data-dsh-cr-pathrow]')) container.remove()
}

/** 把一个消息行上的路径 chip 重建为当前匹配结果(内容稳定时调用)。 */
function applyRowPathChips(row: HTMLElement, matches: RowPathMatches, texts: CrTexts): void {
  removeRowPathChips(row)
  for (const { el, path } of matches.inline) {
    if (!el.isConnected) continue
    el.after(createPathChip(path, texts, true))
  }
  if (matches.plain.length > 0) {
    const container = document.createElement('div')
    container.className = 'dsh-cr-row dsh-cr-pathrow'
    container.dataset.dshCrPathrow = ''
    for (const path of matches.plain) container.appendChild(createPathChip(path, texts, false))
    row.appendChild(container)
  }
}

/**
 * 工具行/消息行的共享按钮排里的路径 chip 对账(数据层调用):
 * 按清单增删 chip(清单为空时清掉旧 chip)。工具行的按钮排可能与
 * diff 按钮共用(同 .dsh-cr-row),只增删自己的 chip,不动其他按钮。
 */
function attachPathChips(host: HTMLElement, paths: string[], texts: CrTexts): void {
  // 先摘掉不在清单里的(内容变化/结果被替换)。
  for (const chip of host.querySelectorAll<HTMLElement>('[data-dsh-cr-pathchip]')) {
    if (!paths.includes(chip.dataset.path ?? '')) chip.remove()
  }
  if (paths.length === 0) return
  let container = host.querySelector<HTMLElement>('.dsh-cr-row')
  if (container === null) {
    container = document.createElement('div')
    container.className = 'dsh-cr-row'
    container.dataset.dshCrRow = ''
    host.appendChild(container)
  }
  const existing = new Set<string>()
  for (const chip of container.querySelectorAll<HTMLElement>('[data-dsh-cr-pathchip]')) {
    if (chip.dataset.path !== undefined) existing.add(chip.dataset.path)
  }
  for (const path of paths) {
    if (existing.has(path)) continue
    container.appendChild(createPathChip(path, texts, false))
  }
}

// —— 候选块探测(DOM 来源)——

/** 探测结果:原始内容 + 是否值得加按钮 + 是否还在流式/运行。 */
interface Probe {
  /** 官方原始内容文本(内容签名,用于判断「内容是否变化」)。 */
  text: string
  /** 是否值得加按钮(语言标签是 diff/patch,或文本形似 git diff)。 */
  candidate: boolean
  /** 终端卡片仍在运行(输出未完成)。 */
  running: boolean
}

/**
 * 定位 markdown 代码块的官方原始内容容器(body)。
 *
 * 不能按「第 2 个子节点」取:React 在语法高亮器就绪时会把 body 从
 * `<pre>` 换成高亮 `<div>`,而新节点会 append 到父级末尾(React 只追踪
 * 自己的子节点,我们的按钮是未追踪节点,会被挤到前面)。
 * 因此按结构找:跳过我们的节点(data-dsh-cr-btn),第一个 PRE 即 body;
 * 没有 PRE 时,第一个「非 banner」的 DIV 即高亮 body。
 */
function findCodeBlockBody(el: HTMLElement): HTMLElement | null {
  const first = el.firstElementChild
  for (const child of el.children) {
    if (!(child instanceof HTMLElement)) continue
    if (child.hasAttribute('data-dsh-cr-btn') || child.hasAttribute('data-dsh-cr-fold')) continue
    if (child.tagName === 'PRE') return child
  }
  for (const child of el.children) {
    if (!(child instanceof HTMLElement)) continue
    if (child.hasAttribute('data-dsh-cr-btn') || child.hasAttribute('data-dsh-cr-fold')) continue
    if (child === first) continue // banner
    if (child.tagName === 'DIV') return child
  }
  return null
}

/** 探测 markdown 代码块:结构为 [banner(语言标签+复制按钮), body]。 */
function probeCodeBlock(el: HTMLElement): Probe | null {
  const banner = el.firstElementChild
  const body = findCodeBlockBody(el)
  if (!(banner instanceof HTMLElement) || body === null) return null
  // 语言标签读取适配前端结构变化:
  // - 新前端(0.1.2-alpha+):bannerWrap > banner > infostring,infostring
  //   是纯语言文本,取到最内层元素;
  // - 旧前端(0.1.0-rc.x):banner 直接是第一子节点,语言的文本节点在
  //   banner 的首个子元素里(也许是 span),最内层取不到时退回浅层读取。
  // 注意不能直接取 banner.textContent:新结构里它混着复制按钮文案(diffCopy)。
  let lang = ''
  const innermost = banner.firstElementChild?.firstElementChild
  if (innermost instanceof HTMLElement) {
    lang = innermost.textContent ?? ''
  } else {
    lang = banner.firstElementChild?.textContent ?? ''
  }
  lang = lang.trim().toLowerCase()
  const text = body.textContent ?? ''
  const candidate = lang === 'diff' || lang === 'patch' || isDiffText(text)
  return { text, candidate, running: false }
}

/**
 * 在终端卡片里找输出容器:跳过第 0 个子节点(头部:命令/状态/复制按钮),
 * 第一个内容形似 git diff 的 div 即输出容器(空态/头部都不会形似 diff,
 * 天然排除);我们的按钮带 data-dsh-cr-btn,一并跳过。
 */
function findOutputContainer(wrapper: HTMLElement): HTMLElement | null {
  const children = wrapper.children
  for (let i = 1; i < children.length; i += 1) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child.tagName !== 'DIV') continue
    if (child.hasAttribute('data-dsh-cr-btn') || child.hasAttribute('data-dsh-cr-fold')) continue
    if (isDiffText(child.textContent ?? '')) return child
  }
  return null
}

/**
 * 输出容器逐行取文本:每行是 div.line(ANSI 已渲染成 span,textContent 即
 * 净化后的纯文本);折叠按钮等非行元素跳过。
 */
function joinOutputLines(container: HTMLElement): string {
  const parts: string[] = []
  for (const child of container.children) {
    if (child instanceof HTMLElement && child.tagName === 'DIV') {
      parts.push(child.textContent ?? '')
    }
  }
  return parts.join('\n')
}

/** 探测终端卡片:运行中直接标记 running,由调用方跳过。 */
function probeTerminal(el: HTMLElement): Probe | null {
  if (el.hasAttribute('data-running')) {
    return { text: '', candidate: false, running: true }
  }
  const output = findOutputContainer(el)
  if (output === null) return null
  const text = joinOutputLines(output)
  return { text, candidate: isDiffText(text), running: false }
}

/** 按元素类型分发探测。 */
function probeFor(el: HTMLElement): Probe | null {
  if (el.classList.contains('md-code-block')) return probeCodeBlock(el)
  if (el.hasAttribute('data-terminal')) {
    // 工具行内的终端卡片:按钮加在行本体上(由数据层注入,折叠时也
    // 可见),这里跳过,避免同一块出现两个按钮。
    if (el.closest('[data-sample="bash"]') !== null) return null
    return probeTerminal(el)
  }
  return null
}

/** 按钮挂载点:代码块 = banner,终端卡片 = header(都是官方第一个子节点)。 */
function buttonHostFor(el: HTMLElement): HTMLElement | null {
  const first = el.firstElementChild
  return first instanceof HTMLElement ? first : null
}

// —— 数据层(折叠的 bash 工具行)——

/**
 * 数据层文本表:node key → { sessionId, diff 文本 }。
 *
 * 折叠的 bash 工具行在 DOM 里只有一行摘要,输出内容随展开才挂载,
 * DOM 探测看不到 —— 只能从 chat 快照(数据层)拿到结果文本。
 */
const pendingTexts = new Map<string, { sessionId: string; text: string }>()

/**
 * 数据层路径表:node key → { sessionId, 结果文本里的本地 diff 路径 }。
 * 与 pendingTexts 同生命周期:bash 工具结果里出现 .diff/.patch 路径时,
 * 给折叠的工具行加路径 chip(结果未挂载到 DOM 也能看到)。
 */
const pendingPaths = new Map<string, { sessionId: string; paths: string[] }>()

/** chat 快照的最小形状(与 dsh-web-enhance 同口径,只取所需字段)。 */
interface ChatLike {
  order: readonly string[]
  nodes: { get(key: string): { kind: string; data: unknown } | undefined }
}

/** 从 tool-call 节点 data 里取工具结果根(root: RunningToolCall | ToolResultNode)。 */
function readToolRoot(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return null
  return (data as { root?: unknown }).root ?? null
}

/** 工具结果是否已落地(settled ToolResultNode:带 content 数组)。 */
function isSettledToolResult(root: unknown): root is { call: { name: string } | null; content: readonly unknown[] } {
  if (typeof root !== 'object' || root === null) return false
  const r = root as { call?: unknown; content?: unknown }
  if (!Array.isArray(r.content)) return false
  // call 头可能被窗口截断(call: null),保守起见只认得到工具名的。
  if (r.call !== null && (typeof r.call !== 'object' || r.call === null || typeof (r.call as { name?: unknown }).name !== 'string')) {
    return false
  }
  return true
}

/** 拼接工具结果 content 里的文本块(工具输出通常是一段 text 块)。 */
function toolResultText(root: unknown): string {
  if (!isSettledToolResult(root)) return ''
  const parts: string[] = []
  for (const block of root.content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as { type?: unknown; text?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/**
 * 把当前会话 chat 快照里「输出形似 git diff 或含本地 diff 路径的 bash
 * 工具结果」同步进文本表/路径表:先清掉本会话旧条目(防巨型文本跨会话
 * 累积),再写入新条目。
 */
function syncDiffToolTexts(sessionId: string, chat: ChatLike): void {
  const found = new Map<string, string>()
  const foundPaths = new Map<string, string[]>()
  for (const key of chat.order) {
    const node = chat.nodes.get(key)
    if (node === undefined || node.kind !== 'tool-call') continue
    const root = readToolRoot(node.data)
    if (root === null || !isSettledToolResult(root)) continue
    if (root.call === null || root.call.name !== 'bash') continue
    const text = toolResultText(root)
    if (isDiffText(text)) found.set(key, text)
    const paths = findDiffPaths(text)
    if (paths.length > 0) foundPaths.set(key, paths)
  }
  for (const [key, entry] of pendingTexts) {
    if (entry.sessionId === sessionId && !found.has(key)) pendingTexts.delete(key)
  }
  for (const [key, entry] of pendingPaths) {
    if (entry.sessionId === sessionId && !foundPaths.has(key)) pendingPaths.delete(key)
  }
  for (const [key, text] of found) pendingTexts.set(key, { sessionId, text })
  for (const [key, paths] of foundPaths) pendingPaths.set(key, { sessionId, paths })
}

/** 按 data-chat-anchor-key 找渲染行(遍历比对,避免 key 特殊字符转义问题)。 */
function findRowByKey(key: string): HTMLElement | null {
  for (const el of document.querySelectorAll('[data-chat-anchor-key]')) {
    if (el instanceof HTMLElement && el.getAttribute('data-chat-anchor-key') === key) return el
  }
  return null
}

/** 给数据层收集到的 bash 工具行加按钮(行未渲染时等下一轮扫描)。 */
function attachToolRowButtons(): void {
  for (const [key, entry] of pendingTexts) {
    const row = findRowByKey(key)
    if (row === null) continue
    const sample = row.querySelector('[data-sample="bash"]')
    if (!(sample instanceof HTMLElement)) continue
    ensureButtons(sample, () => pendingTexts.get(key)?.text ?? entry.text, null)
  }
  // 路径 chip:结果文本里出现本地 diff 路径的工具行(与 diff 按钮独立,
  // 输出形似 diff 但没提到路径时不产生 chip)。
  for (const [key, entry] of pendingPaths) {
    const row = findRowByKey(key)
    if (row === null) continue
    const sample = row.querySelector('[data-sample="bash"]')
    if (!(sample instanceof HTMLElement)) continue
    attachPathChips(sample, entry.paths, CR_TEXTS[detectLang()])
  }
}

// —— 扫描器 ——

/** 一个候选块的跟踪状态(DOM 来源)。 */
interface BlockState {
  /** 上次检测到的内容签名。 */
  text: string
  /** 稳定去抖定时器(null = 没有待处理的加按钮)。 */
  timer: number | null
  /** 上次解析失败的时间戳(重试节流)。 */
  lastTry: number
  /** 上次解析是否失败(失败时内容不变也会按节流重试)。 */
  failed: boolean
  /** 代码块是否折叠原始文本(默认折叠,聊天流保持紧凑)。 */
  folded: boolean
}

/** 一个消息行的路径 chip 状态。 */
interface PathRowState {
  /** 上次挂 chip 时的匹配签名(路径集合,顺序无关)。 */
  sig: string
  /** 稳定去抖定时器。 */
  timer: number | null
}

/**
 * 全文档扫描器:发现候选块、去抖、注入按钮、内容变化时回退。
 *
 * 状态机(每个块):
 * - 内容变化/新元素 → 排 STABLE_MS 去抖;
 * - 去抖到点且内容未再变 → 解析验证(能解析出文件才加按钮);
 * - 内容不再形似 diff / 结构消失 → 移除按钮。
 */
class DiffScanner {
  private readonly states = new WeakMap<HTMLElement, BlockState>()
  /** 消息行路径 chip 的行状态(与 BlockState 并列,策略同款:去抖 + 签名)。 */
  private readonly pathStates = new WeakMap<HTMLElement, PathRowState>()
  private observer: MutationObserver | null = null
  private scanTimer: number | null = null
  private safetyTimer: number | null = null

  start(): void {
    if (this.observer !== null) return
    // 任何 DOM 增删都触发一次去抖扫描:覆盖流式追加、虚拟化重挂载、
    // 工具行展开等所有出现路径。
    this.observer = new MutationObserver(() => this.scheduleScan())
    this.observer.observe(document.body, { childList: true, subtree: true })
    this.scheduleScan()
    // 兜底周期扫描:内容变化理论上都会产生 childList mutation,
    // 这里兜住遗漏路径,顺带让解析失败的重试有机会触发。
    this.safetyTimer = window.setInterval(() => this.scan(), SAFETY_SCAN_MS)
  }

  stop(): void {
    this.observer?.disconnect()
    this.observer = null
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer)
      this.scanTimer = null
    }
    if (this.safetyTimer !== null) {
      clearInterval(this.safetyTimer)
      this.safetyTimer = null
    }
    // states 里的去抖定时器不必逐个清理:到点后 probe 复查会把已断开
    // 元素的文本读成空串、candidate=false,自然放弃;WeakMap 随块 GC。
  }

  /** 合并高频 mutation 为一次扫描。 */
  private scheduleScan(): void {
    if (this.scanTimer !== null) return
    this.scanTimer = window.setTimeout(() => {
      this.scanTimer = null
      this.scan()
    }, SCAN_DEBOUNCE)
  }

  /** 全量扫描:数据层工具行按钮 + DOM 候选块 + 消息行路径 chip。 */
  private scan(): void {
    attachToolRowButtons()
    for (const el of document.querySelectorAll('.md-code-block, [data-terminal]')) {
      this.inspect(el as HTMLElement)
    }
    for (const row of document.querySelectorAll('[data-chat-anchor-key]')) {
      this.inspectPathRow(row as HTMLElement)
    }
  }

  /** 检查一个候选块:内容未变则不动,变了则排去抖,不再形似 diff 则移除按钮。 */
  private inspect(el: HTMLElement): void {
    const probe = probeFor(el)
    if (probe === null || probe.running || !probe.candidate || probe.text.trim() === '') {
      const host = buttonHostFor(el)
      if (host !== null) removeButtons(host)
      // 恢复官方原始显示(此前可能被折叠)。
      const body = findCodeBlockBody(el)
      if (body !== null) body.style.display = ''
      this.states.delete(el)
      return
    }
    const st = this.states.get(el)
    if (st !== undefined && st.text === probe.text) {
      // 内容未变:按钮已加/去抖中 → 无事;解析失败 → 按节流重试。
      if (!st.failed) {
        // 重新同步折叠态:React 可能在后台替换过 body 节点(语法高亮
        // 就绪时 pre → div),新节点需要重新隐藏/显示。
        this.applyFoldState(el, st)
        return
      }
      if (Date.now() - st.lastTry < RETRY_MS) return
      // 失败重试到点:直接走下方加按钮分支(内容稳定,不必再去抖)。
    }
    if (st !== undefined && st.timer !== null) clearTimeout(st.timer)
    const timer = window.setTimeout(() => {
      const cur = this.states.get(el)
      if (cur === undefined || cur.timer !== timer) return
      cur.timer = null
      // 到点复查:内容又变了(流式还在继续)则放弃本次,等下一轮。
      const p2 = probeFor(el)
      if (p2 === null || p2.running || !p2.candidate || p2.text !== cur.text) return
      this.attachButton(el, cur)
    }, STABLE_MS)
    this.states.set(el, {
      text: probe.text,
      timer,
      lastTry: st?.lastTry ?? 0,
      failed: st?.failed ?? false,
      folded: st?.folded ?? true,
    })
  }

  /** 内容稳定后执行:解析验证、折叠原始文本并注入按钮(失败则保持无按钮)。 */
  private attachButton(el: HTMLElement, st: BlockState): void {
    const host = buttonHostFor(el)
    if (host === null) return
    if (parseGitDiff(st.text).length === 0) {
      st.failed = true
      st.lastTry = Date.now()
      removeButtons(host)
      return
    }
    st.failed = false
    const isCodeBlock = el.classList.contains('md-code-block')
    if (isCodeBlock) {
      // 默认折叠:diff 代码块只留标题行 + 按钮,不摊开整段原始文本。
      this.applyFoldState(el, st)
    }
    // 点击时现读文本(React 重渲染后旧引用可能过期)。
    ensureButtons(
      host,
      () => probeFor(el)?.text ?? st.text,
      isCodeBlock ? { folded: st.folded, onToggle: () => this.toggleFold(el) } : null,
    )
  }

  /** 同步代码块的折叠态(官方 body 只改 display,React 不管理这个 style)。 */
  private applyFoldState(el: HTMLElement, st: BlockState): void {
    if (!el.classList.contains('md-code-block')) return
    const body = findCodeBlockBody(el)
    if (body !== null) body.style.display = st.folded ? 'none' : ''
  }

  /** 展开/收起代码块原始文本,并同步按钮文案。 */
  private toggleFold(el: HTMLElement): void {
    const st = this.states.get(el)
    if (st === undefined) return
    st.folded = !st.folded
    this.applyFoldState(el, st)
    const host = buttonHostFor(el)
    const btn = host?.querySelector('[data-dsh-cr-fold]')
    if (btn instanceof HTMLElement) {
      const texts = CR_TEXTS[detectLang()]
      btn.textContent = st.folded ? texts.expand : texts.collapse
    }
  }

  /**
   * 检查一个消息行的本地 diff 路径:
   * - 工具行(含 data-sample)走数据层,这里跳过;
   * - 没有路径/不再有路径 → 移除 chip 并清态;
   * - 签名变更 → 移除旧 chip、排稳定去抖(流式期间 chip 不闪现);
   * - 签名未变 → 校验已挂 chip 与当前 DOM 是否一致(React 可能重建过
   *   code 元素),不一致直接重建(内容稳定,不需要再去抖)。
   */
  private inspectPathRow(row: HTMLElement): void {
    if (row.querySelector('[data-sample]') !== null) return
    // 快速预筛:文本里连 .diff/.patch 都没有就不用走 TreeWalker。
    if (!/\.(?:diff|patch)/i.test(row.textContent ?? '')) {
      removeRowPathChips(row)
      this.pathStates.delete(row)
      return
    }
    const matches = collectRowPathMatches(row)
    const sig = rowPathSig(matches)
    if (matches.inline.length === 0 && matches.plain.length === 0) {
      removeRowPathChips(row)
      this.pathStates.delete(row)
      return
    }
    const st = this.pathStates.get(row)
    if (st !== undefined && st.sig === sig) {
      if (this.pathChipsConsistent(row, matches)) return
      // 内容未变但 chip 缺失(React 重建过节点):能直接重建的前提是
      // 没有在途去抖——否则让去抖到点后再挂,避免流式期间频繁闪动。
      if (st.timer === null) applyRowPathChips(row, matches, CR_TEXTS[detectLang()])
      return
    }
    // 内容在流式变化:立刻摘掉旧 chip(旧路径可能已失效),再去抖后挂新。
    removeRowPathChips(row)
    if (st !== undefined && st.timer !== null) clearTimeout(st.timer)
    const timer = window.setTimeout(() => {
      const cur = this.pathStates.get(row)
      if (cur === undefined || cur.timer !== timer) return
      cur.timer = null
      // 到点复查:内容又变了(流式还在继续)则放弃本次,等下一轮。
      const m2 = collectRowPathMatches(row)
      if (rowPathSig(m2) !== cur.sig) return
      applyRowPathChips(row, m2, CR_TEXTS[detectLang()])
    }, STABLE_MS)
    this.pathStates.set(row, { sig, timer })
  }

  /** 校验消息行上已挂的 chip 与当前匹配是否一致(数量 + 路径 + 锚点)。 */
  private pathChipsConsistent(row: HTMLElement, matches: RowPathMatches): boolean {
    const chips = row.querySelectorAll<HTMLElement>('[data-dsh-cr-pathchip]')
    if (chips.length !== matches.inline.length + matches.plain.length) return false
    const inlineOk = new Set(matches.inline.map((m) => m.path))
    const plainOk = new Set(matches.plain)
    for (const chip of chips) {
      const path = chip.dataset.path ?? ''
      if (chip.dataset.inline === 'true') {
        // 内联 chip 必须仍紧跟在原 code 元素后面,且 code 文本未被改写。
        if (!inlineOk.has(path)) return false
        const sib = chip.previousElementSibling
        if (!(sib instanceof HTMLElement) || sib.tagName !== 'CODE') return false
        if ((sib.textContent ?? '') !== path) return false
      } else if (!plainOk.has(path)) {
        return false
      }
    }
    return true
  }
}

// —— 插件主体 ——

/**
 * 需要的 client 服务:slots(slot 注册)、locale(界面语言检测)。
 *
 * cordis 的服务访问必须先在这里声明注入,否则 apply 里读 ctx.locale
 * 会抛 "cannot get property 'locale' without inject" —— loader entry
 * 应用失败会让整个客户端组合树崩溃(白屏)。这也是上次事故的根因。
 * 官方装配含 dsh-client-locale,服务存在;万一未来缺失,inject 返回
 * undefined,detectLang 里会退到浏览器语言,不会崩。
 */
export const inject = ['slots', 'locale']

/** Client 插件 body:接管官方 locale 服务,注册扫描器宿主与数据层监听。 */
export function apply(ctx: ClientContext): void {
  // 接管官方 locale 服务(运行时形状校验;缺省时 detectLang 退浏览器语言)。
  const locale = ctx.locale
  if (typeof locale === 'object' && locale !== null && typeof (locale as { getLocale?: unknown }).getLocale === 'function') {
    localeService = locale as LocaleService
  }
  ctx.slots.inject(
    'shell.overlay',
    () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'code-review-enhancer',
    }, CodeReviewEnhancer),
  )
  ctx.slots.inject(
    'conversation.session.header.actions',
    () => ctx.slots.register({
      name: 'conversation.session.header.actions',
      id: 'code-review-tool-watcher',
      // 官方条目:agent-preset=-10、subagent-catalog=10、job-list=20,
      // web-enhance=15。取 25 排在最后,不与他人并列。
      order: 25,
    }, DiffToolButtonWatcher),
  )
}

/**
 * 扫描器宿主组件(root 作用域,全局只此一份):挂载时注入样式、启动
 * 全文档扫描、监听审查页的评论回传消息,卸载时全部清理。
 * 自身渲染 null,不占任何界面空间。
 */
function CodeReviewEnhancer() {
  useEffect(() => {
    ensureStyle()
    const scanner = new DiffScanner()
    scanner.start()
    const onMessage = handleReviewMessage
    window.addEventListener('message', onMessage)
    return () => {
      scanner.stop()
      window.removeEventListener('message', onMessage)
    }
  }, [])
  return null
}

/**
 * 会话标准 props 的最小形状(conversation.session.header.actions 内容条目
 * 运行时实际收到的字段;新旧前端都包含,只声明所需部分)。
 *
 * 关键差异(0.1.2-alpha.4 前端重构):
 * - 旧前端(0.1.0-rc.x):chat 快照挂在会话快照的 `chat` 字段,
 *   用 useSession((s) => s.chat) 读取;
 * - 新前端:会话快照不再有 chat 字段,聊天快照改由 dsh-client-ui-chat
 *   通过 uiSession.provide({ hooks: ["chat"] }) 注册成会话标准 hook
 *   useChat(形状仍是 { order, nodes, locations, timeline, ... },与
 *   ChatLike 兼容)。useChat 缺失时(如 chat 插件不在组合内)退回旧路径。
 */
interface HeaderActionsProps {
  sessionId: string
  useSession<T>(selector: (snapshot: { chat?: ChatLike }) => T): T
  useChat?: <T>(selector: (snapshot: ChatLike) => T) => T
  inputActions?: { setDraft(text: string): void; submit?(): void }
}

/**
 * 数据层监听(session 作用域,随会话切换自动重订阅):
 * 1. 订阅当前会话 chat 快照,把输出形似 git diff 的 bash 工具结果同步
 *    进文本表,扫描器据此给折叠的工具行加按钮;
 * 2. 注册当前会话的 composer API —— 审查页回传的评论(AI 审查指令)
 *    经 inputActions.setDraft(官方单一写入口)写入对话框,AI 审查
 *    再加一步 submit 自动发送(官方 0.1.x 可能没有 submit,探测后
 *    挂载,缺失时只填草稿、用户手动回车)。自身渲染 null。
 */
function DiffToolButtonWatcher({ useSession, useChat, sessionId, inputActions }: HeaderActionsProps) {
  // chat 快照读取:新前端走会话标准 hook useChat;旧前端退回
  // useSession((s) => s.chat)。选哪条分支由运行时环境决定,同一环境内
  // 每次渲染恒定走同一分支,不违反 React hook 顺序规则。
  const chat = useChat !== undefined
    ? useChat((state) => state)
    : useSession((state) => state.chat)
  useEffect(() => {
    if (chat !== undefined) syncDiffToolTexts(String(sessionId), chat)
  }, [chat, sessionId])
  useEffect(() => {
    // 只清理自己注册的 API 对象(多组件实例并存时互不误删)。
    const api: ComposerApi = {
      setDraft: (text: string): void => {
        inputActions?.setDraft(text)
      },
    }
    // submit 是官方 0.2.x 才加入的 action;旧版缺失时降级为仅填草稿。
    if (typeof inputActions?.submit === 'function') {
      api.submit = (): void => {
        inputActions.submit?.()
      }
    }
    composerApi = api
    return () => {
      if (composerApi === api) composerApi = null
    }
  }, [inputActions])
  return null
}
