import type { FastifyInstance, FastifyReply } from 'fastify'
import type { IosPlatformDeviceCheckService } from '../ios/platform-device-check.js'
import { XcodeConfigurationError } from '../ios/xcode-catalog.js'
export function registerIosTaskDeviceCheckRoutes(app: FastifyInstance, service: IosPlatformDeviceCheckService) {
  const endpoint = (action: () => unknown, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    try { return action() } catch (error) {
      if (error instanceof XcodeConfigurationError) return reply.code(error.statusCode).send({ code: error.code, message: error.message })
      throw error
    }
  }
  app.get<{ Params: { taskId: string } }>('/api/ios/xcode/tasks/:taskId/device-check', (request, reply) => endpoint(() => service.latest(request.params.taskId), reply))
  app.post<{ Params: { taskId: string } }>('/api/ios/xcode/tasks/:taskId/device-check', { bodyLimit: 1024 }, (request, reply) => endpoint(() => reply.code(202).send(service.request(request.params.taskId, request.body)), reply))
}
