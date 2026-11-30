export interface CompatibilityStatus {
  state: 'idle' | 'queued' | 'processing' | 'ready' | 'failed' | 'unavailable'
  percent?: number
  message?: string
}
