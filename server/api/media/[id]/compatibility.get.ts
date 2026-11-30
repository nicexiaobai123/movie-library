import { setHeader } from 'h3'
import { endpoint, routeId } from '../../../http/handlers.ts'

export default endpoint((event, runtime) => {
  setHeader(event, 'Cache-Control', 'no-store')
  return runtime.compatibility.status(routeId(event))
})
