import { Alert, Button, Card } from 'antd'
import { useEffect, useState } from 'react'
import { Navigate, useLocation, useParams } from 'react-router-dom'

import { legacyDestination, runPath } from '../navigation/platformNavigation'
import { platformClient } from '../platform/client'

export function LegacyRoutePage({ entry }: { entry: 'tasks' | 'create' | 'devices' }) {
  const location = useLocation()
  const destination = legacyDestination(entry, location.search)
  return destination ? <Navigate to={`${destination}${location.hash}`} replace />
    : <Alert type="error" showIcon message="旧链接的平台参数无效" description="只支持 android 或 ios，不会默认进入其他平台。" />
}

export function LegacyExecutionPage() {
  const { id } = useParams()
  const location = useLocation()
  const [result, setResult] = useState<{ id?: string; destination?: string; error?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setResult(undefined)
    if (!id) return
    void platformClient.getTask(id).then((task) => {
      if (!active) return
      if (!task) setResult({ id, error: '任务不存在' })
      else {
        const destination = runPath(task)
        setResult({ id, destination, error: destination ? undefined : '无法确认任务平台，不会默认进入 Android' })
      }
    }).catch((error) => {
      if (active) setResult({ id, error: `任务加载失败：${error instanceof Error ? error.message : String(error)}` })
    })
    return () => { active = false }
  }, [id, retry])
  if (!result || result.id !== id) return <Card loading />
  if (result.destination) return <Navigate to={`${result.destination}${location.search}${location.hash}`} replace />
  return <Alert type="error" showIcon message={result.error} action={<Button onClick={() => setRetry((value) => value + 1)}>重新加载</Button>} />
}
