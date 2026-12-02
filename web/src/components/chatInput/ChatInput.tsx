import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import {
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import { IconCloseOutline20 } from '../base/icons-extra.js'
import { ImageEditor } from './ImageEditor.js'
import { pushBackHandler } from '../../services/backStack.js'
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
import { useRelay } from '../../services/relay.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
  type DraftAttachment,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { prepareUploadFile } from '../../services/imageCompress.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const model = useSettings((state) => state.model)
  // Pro 不支持服务端搜索；接口被禁用时也不可用。按钮保留但置灰
  const searchRouteDisabled = useRelay((state) => state.routes.search.target === 'disabled')
  const searchProUnavailable = model === 'deepseek-v4-pro'
  const searchDisabled = searchRouteDisabled || searchProUnavailable
  const searchTip = searchProUnavailable
    ? t('searchProUnavailable')
    : searchRouteDisabled
      ? t('searchDisabledTip')
      : t('deactivatedSearchTooltip')
  useEffect(() => {
    if (searchDisabled && search) {
      setSearch(false)
    }
  }, [searchDisabled, search])
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [editingFile, setEditingFile] = useState<File | null>(null)
  /** 正在被替换的草稿附件（从预览里点「编辑」时记下 id） */
  const [editingAttachmentId, setEditingAttachmentId] = useState<string | null>(null)
  /** 缩略图大图预览 */
  const [previewItem, setPreviewItem] = useState<DraftAttachment | null>(null)

  // 返回键：关闭附件大图预览
  useEffect(() => {
    if (!previewItem) {
      return
    }
    return pushBackHandler(() => setPreviewItem(null))
  }, [previewItem])

  const addFiles = (files: File[]) => {
    // 上传前按「压缩图片」的设置处理一遍（无损模式直接跳过）
    void (async () => {
      const prepared = await Promise.all(files.map((file) => prepareUploadFile(file)))
      const error = addDraftFiles(sessionId, prepared, useSettings.getState().apiKey ?? '')
      if (error) {
        showToast(error)
      }
    })()
  }

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    // 选图后直接压缩上传，不再自动进入圈画标注；
    // 需要标注时点输入框里的缩略图 → 大图预览 →「编辑」，走 replace 流程换掉这张附件。
    addFiles(files)
  }
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    const commit = (): boolean => {
      // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
      if (!ensureApiKey() || !sendMessage(sessionId)) {
        return false
      }
      stopReadAloud()
      if (isMobile) {
        textareaRef.current?.blur()
      } else {
        textareaRef.current?.focus()
      }
      return true
    }
    // 新对话的第一条消息：用视图过渡让输入框从页面中部平滑落到底部。
    // 不支持 View Transitions 的浏览器直接提交，不影响功能。
    type TransitionDocument = Document & {
      startViewTransition?: (callback: () => void) => unknown
    }
    const doc = document as TransitionDocument
    if (!isMobile && sessionId === null && typeof doc.startViewTransition === 'function') {
      doc.startViewTransition(() => {
        flushSync(commit)
      })
      return
    }
    commit()
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments
        items={attachments}
        onRetry={retryFile}
        onRemove={removeFile}
        onPreview={setPreviewItem}
      />
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          enterKeyHint="enter"
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') {
              return
            }
            // 输入法组合中按 Enter 是上屏候选词，不当作发送
            if (event.nativeEvent.isComposing) {
              return
            }
            // Shift+Enter 保持默认换行
            if (event.shiftKey) {
              return
            }
            event.preventDefault()
            if (canSend) {
              send()
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <Tooltip content={t('deactivatedThinkTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          <Tooltip content={searchTip}>
            <button
              type="button"
              className={clsx(styles.toggle, search && styles.selected, searchDisabled && styles.toggleDisabled)}
              aria-label={t('search')}
              aria-pressed={search}
              aria-disabled={searchDisabled}
              onClick={() => {
                if (searchDisabled) {
                  showToast({
                    key: searchProUnavailable ? 'searchProUnavailable' : 'searchDisabledTip',
                  })
                  return
                }
                setSearch(!search)
              }}
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          </Tooltip>
        </div>
        <div className={styles.right}>
          <VoiceButton
            status={voice.status}
            disabled={!voice.available}
            seconds={voice.seconds}
            onStart={() => {
              if (!useChatStore.getState().importingHistory && ensureApiKey()) {
                void voice.start()
              }
            }}
            onFinish={() => {
              void voice.finish()
            }}
            onCancel={() => {
              voice.cancel()
              showToast({ key: 'voiceCancelled' })
            }}
          />
          <IconButton
            size="m"
            tone="primary"
            className={styles.attachButton}
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {previewItem?.previewUrl
        ? createPortal(
            <div
              className={styles.previewMask}
              role="dialog"
              aria-modal="true"
              data-ds-no-swipe=""
              onClick={() => setPreviewItem(null)}
            >
              <img
                className={styles.previewImg}
                src={previewItem.previewUrl}
                alt={previewItem.file.name}
                data-ds-no-swipe=""
                onClick={(event) => event.stopPropagation()}
              />
              <button
                type="button"
                className={styles.previewClose}
                aria-label={t('cancel')}
                onClick={() => setPreviewItem(null)}
              >
                <IconCloseOutline20 />
              </button>
              <button
                type="button"
                className={styles.previewEdit}
                onClick={(event) => {
                  event.stopPropagation()
                  setEditingAttachmentId(previewItem.id)
                  setEditingFile(previewItem.file)
                  setPreviewItem(null)
                }}
              >
                {t('editImage')}
              </button>
            </div>,
            document.body
          )
        : null}
      {editingFile ? (
        <ImageEditor
          file={editingFile}
          onCancel={() => {
            setEditingFile(null)
            setEditingAttachmentId(null)
          }}
          onDone={(edited) => {
            const replaceId = editingAttachmentId
            setEditingFile(null)
            setEditingAttachmentId(null)
            // 从预览进入编辑：用新图替换原附件，而不是再追加一张
            if (replaceId) {
              removeDraftAttachment(sessionId, replaceId)
            }
            addFiles([edited])
          }}
        />
      ) : null}
      {dragging ? <DragMask /> : null}
    </div>
  )
}
