/** 训练控制器各面板共用的写操作收口：忙态、成功提示、失败原因与过期修订号处理。
 *
 *  写操作都带读取时的 revision；服务端回 `TRAINING_REVISION_STALE` 时提示「已被他人修改，
 *  已刷新」并调用 onStale 重读，其他错误原样显示 code 与 detail，绝不把失败画成成功。
 */
import { useCallback, useState } from 'react'
import { errorText, PlatformApiError } from '../api.js'
import { t, type Locale } from './i18n.js'

/** 一次写操作的失败：过期修订号单独成态（界面重读并提示），其余错误原样显示原因。 */
export interface TrainingWriteFailure {
  stale: boolean
  message: string
}

/** 判断写操作失败是否属于「修订号过期」：控制面码优先，409 只作为同一事实的兜底。 */
export function trainingWriteFailure(reason: unknown): TrainingWriteFailure {
  const stale = reason instanceof PlatformApiError
    && (reason.code === 'TRAINING_REVISION_STALE' || reason.status === 409)
  return { stale, message: errorText(reason) }
}

/** 写操作的统一收口：忙态、成功提示、失败原因各自成态；过期修订号交给 onStale 重读。 */
export function useTrainingWrite({ locale, onStale }: {
  locale: Locale
  onStale(): Promise<void>
}) {
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const run = useCallback(async <T,>(
    kind: string,
    task: () => Promise<T>,
    accept: (value: T) => void,
    done: string,
  ): Promise<boolean> => {
    setBusy(kind)
    setError('')
    setNotice('')
    try {
      accept(await task())
      setNotice(done)
      return true
    } catch (reason) {
      const failure = trainingWriteFailure(reason)
      if (failure.stale) {
        setNotice(t('panel.training.stale', locale))
        await onStale()
      } else {
        setError(failure.message)
      }
      return false
    } finally {
      setBusy('')
    }
  }, [locale, onStale])
  return { busy, notice, error, setError, setNotice, run }
}

/** 写操作的结果行：成功提示与失败原因都如实显示，空时不占位。 */
export function TrainingWriteLines({ notice, error, locale }: { notice: string; error: string; locale: Locale }) {
  return (
    <>
      {notice ? <p className="ec-wb-muted" role="status" data-testid="training-notice">{notice}</p> : null}
      {error
        ? <p className="ec-wb-error-text" role="alert" data-testid="training-write-error">{t('panel.training.writeError', locale).replace('{message}', error)}</p>
        : null}
    </>
  )
}
