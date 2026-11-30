import type { CompatibilityStatus } from '#shared/types/playback'

// Original playback stays the fast path. Only a failed video track starts this
// flow; leaving the page stops polling, not the shared job on the server.
export function usePlaybackCompatibility(original: Readonly<Ref<string | undefined>>) {
  const status = shallowRef<CompatibilityStatus | null>(null)
  const pending = computed(() => status.value?.state === 'queued' || status.value?.state === 'processing')
  const usingCompatible = computed(() => status.value?.state === 'ready')
  const playbackUrl = computed(() => usingCompatible.value && original.value ? `${original.value}/compatible` : original.value)
  let request: AbortController | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined

  function reset() {
    request?.abort()
    request = undefined
    clearTimeout(pollTimer)
    pollTimer = undefined
    status.value = null
  }

  function isCurrent(controller: AbortController, source: string) {
    return request === controller && !controller.signal.aborted && original.value === source
  }

  async function update(source: string, controller: AbortController, method: 'GET' | 'POST') {
    try {
      const next = await $fetch<CompatibilityStatus>(`${source}/compatibility`, {
        method, signal: controller.signal, timeout: 12_000, retry: 0,
      })
      if (!isCurrent(controller, source)) return
      status.value = next.state === 'idle'
        ? { state: 'failed', message: '兼容版任务已中断，请重试。' }
        : next
      if (pending.value) pollTimer = setTimeout(() => { void update(source, controller, 'GET') }, 1500)
    } catch {
      if (!isCurrent(controller, source)) return
      status.value = { state: 'failed', message: '无法查询兼容版，请检查连接后重试。' }
    }
  }

  async function prepare(checkOriginal: boolean) {
    const source = original.value
    if (!source || pending.value || usingCompatible.value) return
    reset()
    const controller = new AbortController()
    request = controller
    status.value = { state: 'queued', message: '正在检查视频并准备兼容版…' }
    if (checkOriginal) {
      // A missing source or a failed HTTP request can also surface as media
      // error 4. Do not schedule a transcode for an unreachable stream.
      try {
        await $fetch(source, { method: 'HEAD', signal: controller.signal, timeout: 5000, retry: 0 })
      } catch {
        if (isCurrent(controller, source)) {
          status.value = { state: 'failed', message: '无法读取原视频。请检查连接，或重新载入后重试。' }
        }
        return
      }
    }
    if (isCurrent(controller, source)) await update(source, controller, 'POST')
  }

  watch(original, reset, { flush: 'sync' })
  onScopeDispose(reset)
  return { status, pending, usingCompatible, playbackUrl, prepare, reset }
}
