# 客户端改动说明（配合中继 v2.6.8）

本轮针对你列的清单，客户端侧共 4 处改动。全部已落地并通过 `tsc --noEmit`。

---

## 1. 实时同步（对应第 0 条）

### 新增 `web/src/services/liveSync.ts`

订阅中继新增的 `GET /api/v1/sync/stream`（SSE）。

**为什么不用 `EventSource`**：它不能带自定义请求头，而中继鉴权走 `x-relay-token`。
把令牌塞进 query 会落进隧道/代理日志，所以用 `fetch` + `ReadableStream` 手工解析 SSE。

关键设计：

| 点 | 做法 | 原因 |
| --- | --- | --- |
| 断线重连 | 指数退避 1s→30s | 隧道抖动时不至于疯狂重连 |
| 回前台 | `visibilitychange` 立即重连 | 息屏后连接会被系统掐掉 |
| 变更应用 | 先用事件元数据**增量更新** | 见下面第 2 点，避免拉全量索引 |
| 新会话 | 才触发一次完整同步 | 本地没有正文，必须补 |
| 开关 | 不看 `alwaysSync` | 那个开关只管「启动时全量同步」，与实时通道无关；用它判断会让默认配置下永不生效 |

### `web/src/app/App.tsx`

```ts
useEffect(() => {
  if (!ready || !disclaimerAccepted) return
  if (!syncServer()) return
  startLiveSync()
  return () => { stopLiveSync() }
}, [ready, disclaimerAccepted])
```

---

## 2. 性能：为什么不能直接调 `syncWithRelay`

第一版实现是「收到事件就跑一次同步」，但服务器优先模式（`serverMode`）下 `syncByIndex`
会拉**全量索引**——你库里有 1477 条，聊天时一轮产生几十个事件，等于每秒拉几百 KB。

所以新增了 `applyRealtimeChange(id, updatedAt, deleted)`（`chat/store.ts`）：

- 本地已有该会话 → 只推进 `updatedAt`（取较新）、处理删除标记，**不发请求**
- 本地没有该会话 → 返回 `'unknown'`，由调用方触发一次完整同步

`updatedAt <= current.updatedAt` 时直接忽略，防止乱序事件把刚更新的会话按回去。

---

## 3. 会话时间回退（对应第 1 条）

### `chat/store.ts` → `applyRemoteIndex`

```ts
// 改前：无条件用服务端时间覆盖
next[at] = { ...current, updatedAt: summary.updatedAt, title }

// 改后：取较新
const updatedAt = Math.max(current.updatedAt || 0, summary.updatedAt || 0)
next[at] = { ...current, updatedAt, title, pinned }
```

**根因**：这行在 `pushLocalSessions` **之前**执行。本地刚在旧会话里发了消息（`updatedAt`
已是今天、列表已移到顶部），同步时被服务端旧时间覆盖 → 跳回原位，而且推上去的也是旧时间，
形成死循环。取 `Math.max` 后本地新时间保住，随后的推送才能把新时间带上服务端。

---

## 4. 置顶（对应第 1.5 条）

服务端早就加了 `sessions.pinned` 列，但列表接口没排序、没返回，等于白存。已补齐两端：

### 服务端
- `listSessionIndex`：`ORDER BY pinned DESC, updated_at DESC`
- `/api/v1/sync/index` 返回 `pinned`
- `PATCH /web/chats/:id/pin` 支持 `{ pinned: false }` 取消置顶

### 客户端
- `types.ts`：`Session` 加 `pinned?: boolean`，`SessionSummary` 纳入 `pinned`
- `syncStore.ts`：`RemoteIndexEntry` 加 `pinned?: boolean`
- `relaySync.ts`：`syncByIndex` 把 `entry.pinned` 传进 summary
- `store.ts`：
  - `sortSessions` 置顶优先
  - `applyRemoteIndex` 合并时 `pinned` 以本地为准（`current.pinned ?? summary.pinned`），
    避免「刚点了置顶又被服务端的旧值覆盖」

**还需要你补的**：会话右键菜单里加「置顶/取消置顶」，调：

```ts
await relayFetch(server, `/web/chats/${encodeURIComponent(id)}/pin`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ pinned: nextPinned }),
})
```

然后本地立刻 `set` 一下 `sessions` 里那条的 `pinned`（不要等同步回来）。

---

## 待办：本轮没动客户端渲染

第 3 条里的渲染问题（思考过程乱码、搜索链接不可点、数学公式不渲染）是**独立的一大块**，
需要引入 KaTeX + 重写 `MarkdownAstRenderer`。建议单独一轮做，方案：

1. 装 `katex` + `@types/katex`
2. `parse.ts` 已经用了 `micromark-extension-llm-math`，只需在 AST 渲染层把 `inlineMath`/`math` 节点交给 `katex.renderToString`
3. 思考过程的 `thinking.markdown.css` 需要限制行内代码块的宽度，当前的错乱大概率是 `<pre>` 没有 `white-space: pre-wrap` + 容器宽度约束

需要我做的话告诉我，我按 chat-demo 的实现搬。
