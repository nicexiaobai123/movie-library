import { getHeader, setHeader, setResponseStatus } from 'h3'
import { LibraryError } from '../../../domain/errors.ts'
import { requireSameOrigin } from '../../../http/access.ts'
import { endpoint, routeId } from '../../../http/handlers.ts'

export default endpoint(async (event, runtime) => {
  setHeader(event, 'Cache-Control', 'no-store')
  requireSameOrigin(event, runtime)
  const length = getHeader(event, 'content-length')
  if ((length !== undefined && length !== '0') || getHeader(event, 'transfer-encoding') !== undefined) {
    throw new LibraryError(400, '请求生成兼容版时不需要请求体。')
  }
  const status = await runtime.compatibility.status(routeId(event), true)
  if (status.state === 'queued' || status.state === 'processing') setResponseStatus(event, 202)
  return status
})
